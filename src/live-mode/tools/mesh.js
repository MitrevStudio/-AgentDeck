// Live Mode tools: the other computers and the phones (docs/MESH.md, docs/MOBILE.md) - what Settings -> Computers
// and a project's "Clone to…" do: the paired computers and phones with their state, this computer's name and mesh
// settings, pairing, the pairing code, a phone's invite, forgetting a computer or a phone, a computer's readiness
// for git, and cloning a project there.
//
// Not here, because they are tools already: a computer's projects (list_projects with computer), adding a folder
// there (add_project), a session or a shell there (start_session, resume_session, open_terminal).
//
// A secret never goes back to the model. The pairing code and a phone's invite are shown by the app, in its own
// Settings window (Settings -> Computers, app.window.openSettings("nodes")), and the tool answers only that it is on
// the screen: whatever links.self(), links.regenerateCode(), links.invite() or the app's mesh functions answer is
// dropped here, never passed on.
//
// Asked first (risk "confirm"): a new code, pairing, forgetting a computer or a phone, the proxy. Showing the code,
// a phone's invite, the mesh settings and a paired computer's git setup run at once. The computer or phone a
// confirmation is about is kept by its id (resolve): after the yes that one is acted on, and only
// while it is still paired.
// The mesh itself has no switch in AgentDeck: it runs while the app does (list_computers says when it could not start).
//
// Beside deps.links and the app's table, this needs deps.app.mesh (main.js meshSettings): forget(id),
// pair(address, code) -> { ok, node | error }, and optionally forgetPhone(id) -> { still }, error() -> why the mesh
// is off, showPhoneInvite() -> the "Add a phone" dialog opened in Settings.
const { obj } = require("./index");
const { safeName } = require("../safe");

const AGENTS = ["Claude", "Codex", "OpenCode"];
const COMPUTER = { type: "string", minLength: 1, maxLength: 80, description: "The name of a paired computer, from list_computers" };
const PROJECT = { type: "string", minLength: 1, maxLength: 1000, description: "A project's name (a part of it will do) or its path, from list_projects" };
const SETTINGS_PANE = "nodes"; // Settings -> Computers (voice/ui/settings.html)
const ON_SCREEN = "Settings → Computers";
const GOODBYE_MS = 8000; // the model's answer, and one sentence of it said aloud
const GOODBYE = "It happens in a few seconds and ends this conversation: say goodbye in one short sentence now, and call nothing else.";
const low = s => String(s ?? "").trim().toLowerCase();
const iso = ms => (ms ? new Date(ms).toISOString() : null);
const short = id => String(id || "").slice(0, 8);
// git@host:a/b.git and ssh://git@host/a/b as https (clone-ui.js toHttps).
function toHttps(url) {
  const u = String(url || "").trim();
  let m = /^[\w.-]+@([\w.-]+):(.+)$/.exec(u);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = /^ssh:\/\/(?:[\w.-]+@)?([\w.-]+)(?::\d+)?\/(.+)$/.exec(u);
  return m ? `https://${m[1]}/${m[2]}` : u;
}
const isSsh = url => /^[\w.-]+@[\w.-]+:|^ssh:\/\//.test(String(url || "").trim());

module.exports = deps => {
  const { find, app, links, t } = deps;
  const nameOf = n => safeName(n.name, 60) || short(n.id);
  // This computer as the mesh has it, or an error that says the mesh is off. Its `code` is never read here.
  function self() {
    const me = links?.self?.();
    if (!me) throw new Error(`The mesh is not running on this computer${whyOff() ? `: ${whyOff()}` : "."}`);
    return me;
  }
  const whyOff = () => { try { return String(app?.mesh?.error?.() || ""); } catch { return ""; } };
  const mesh = fn => {
    if (typeof app?.mesh?.[fn] !== "function") throw new Error("That is not available from Live Mode yet. It can be done in Settings → Computers.");
    return app.mesh[fn];
  };
  // The Settings window on Computers, where the app itself shows what must not be said aloud.
  async function showSettings() {
    if (await app.window.openSettings(SETTINGS_PANE) === false) throw new Error("The Settings window is not available.");
  }
  const all = () => links?.nodes?.() || [];
  const phones = () => all().filter(n => n.kind === "mobile");
  // One of `list` by its id, its name or a part of the name; several that fit are named, so the model asks which.
  function one(list, said, what) {
    const q = low(said);
    for (const fits of [n => low(n.id) === q, n => low(n.name) === q, n => low(n.name).length > 2 && q.length > 1 && (low(n.name).includes(q) || q.includes(low(n.name)))]) {
      const hits = list.filter(fits);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new Error(`Several ${what}s match "${said}": ${hits.map(nameOf).join("; ")}. Ask the user which one.`);
    }
    return null;
  }
  // A paired computer (never this one) -> its node. online: it must be connected now.
  function computer(said, { online = false } = {}) {
    const id = find.computer(said, { online });
    if (!id) throw new Error("That is this computer. Name one of the paired computers (list_computers).");
    return all().find(n => n.id === id) || { id, name: find.nodeName(id) };
  }
  function phone(said) {
    const hit = one(phones(), said, "phone");
    if (!hit) throw new Error(`No phone matches "${said}". Paired phones: ${phones().map(nameOf).join(", ") || "none"}.`);
    return hit;
  }
  // A computer found on the network and not paired yet, as the pairing takes it (settings-nodes.js): through a relay
  // by its id, else by its address and port.
  function found(said) {
    const hit = one((links?.discovered?.() || []).filter(n => !all().some(p => p.id === n.id)), said, "computer");
    return hit ? { name: nameOf(hit), address: hit.via?.length ? hit.id : `${hit.address}:${hit.port}` } : null;
  }
  // Where pair_computer goes: a found computer by its name, else the address as it was said.
  const pairTarget = said => found(said) || { name: String(said).trim(), address: String(said).trim() };
  // A paired computer or phone as a confirmation keeps it, and that it is still paired when the yes comes.
  const recordOf = n => ({ id: n.id, name: nameOf(n) });
  function still(r, list, what) {
    if (!r || typeof r.id !== "string") throw new Error("This runs only on the user's confirmation. Call the tool again so they are asked.");
    const n = list().find(x => x.id === r.id);
    if (!n) throw new Error(`The ${what} ${safeName(r.name, 60)} is not paired any more. Nothing was done.`);
    return n;
  }

  // A conversation with a phone (audioOnly): is it that phone's own link this is about? What cuts it off waits until the
  // result is back and a sentence was said (goodbyeMs), and the model is told so.
  const caller = () => (deps.audioOnly && typeof deps.caller === "function" ? deps.caller() : "");
  const goodbyeMs = deps.timing?.goodbyeMs ?? GOODBYE_MS;
  const soon = fn => { setTimeout(() => { Promise.resolve().then(fn).catch(e => deps.log?.(`tool: a step after the goodbye failed (${e?.code || e?.name || "Error"})`)); }, goodbyeMs); };
  // The relay the phone reaches this computer through (links.js nodes(): via).
  const callersRelay = id => Boolean(caller()) && (all().find(n => n.id === caller())?.via || []).includes(id);

  return [
    { name: "list_computers", area: "mesh", risk: "read", returnsUntrusted: "names", source: "computer",
      description: "This computer's name and mesh settings, the paired computers and relays (connected or not, version, how many projects each shows), the paired phones, and the computers found on the network that are not paired yet. Use it before anything that names a computer or a phone.",
      parameters: obj({}),
      async run() {
        const me = links?.self?.() || null;
        const reg = await find.registry().catch(() => ({ projects: [] }));
        const paired = all();
        const names = id => paired.find(n => n.id === id)?.name || short(id);
        const off = whyOff();
        return {
          // Only what may be said: the code that self() carries stays out.
          thisComputer: me ? { name: me.name, port: me.port, discoverable: me.discoverable !== false, proxy: me.proxy ? "set" : "none" } : null,
          mesh: me ? "running" : "off", ...(me || !off ? {} : { reason: off }),
          computers: paired.filter(n => n.kind !== "mobile").map(n => ({
            name: nameOf(n), kind: n.relayOnly ? "relay" : "computer", online: n.status === "online" || (n.status === undefined && Boolean(links.online?.(n.id))),
            version: n.version || undefined, needsUpdate: n.outdated || undefined, through: n.via?.length ? n.via.map(names) : undefined,
            problem: n.error || undefined, projects: (reg.projects || []).filter(p => p.node === n.id).length, lastSeen: n.status === "online" ? undefined : iso(n.lastSeen)
          })),
          phones: phones().map(n => ({ name: nameOf(n), online: n.status === "online", pairedAt: iso(n.pairedAt) })),
          foundOnNetwork: (links?.discovered?.() || []).filter(n => !paired.some(p => p.id === n.id)).slice(0, 20).map(n => ({ name: nameOf(n), through: n.via?.length ? "a relay" : undefined }))
        };
      } },
    { name: "show_pairing_code", area: "mesh", risk: "act", returnsUntrusted: false,
      description: "Shows this computer's pairing code on the screen, in Settings → Computers, so that another computer can be paired with it. The code is a secret: it is never given to you, and you must not ask the user to read it out.",
      parameters: obj({}),
      resolve: () => ({ name: self().name }),
      async run() {
        self();
        await showSettings();
        return { shown: true, where: ON_SCREEN, note: deps.audioOnly ? "The code is in the Settings window on the computer, for whoever is there. It is not given here; do not ask for it or say it." : "The code is on the screen in the Settings window. It is not given here; do not ask for it or say it." };
      } },
    { name: "new_pairing_code", area: "mesh", risk: "confirm", returnsUntrusted: false,
      description: "Replaces this computer's pairing code with a new one and shows it on the screen in Settings → Computers. The old code stops working for new pairings; computers and phones that are paired already stay paired. The code itself is never given to you.",
      parameters: obj({}),
      resolve: () => ({ name: self().name }),
      confirmText: (_args, _deps, r) => t("liveMode.confirm.newPairingCode", { name: r.name }),
      async run() {
        self();
        links.regenerateCode(); // what it answers is the code: dropped
        let shown = true;
        try { await showSettings(); } catch { shown = false; }
        return { changed: true, shown, where: shown ? ON_SCREEN : undefined, note: "The new code is in Settings → Computers. It is not given here; do not ask for it or say it." };
      } },
    { name: "invite_phone", area: "mesh", risk: "act", returnsUntrusted: false,
      description: "Starts adding a phone (the AgentDeck Remote app): opens Settings → Computers, where the one-time QR code for the phone is made and shown. The phone gets control of this computer's sessions and terminals. The code is never given to you.",
      parameters: obj({}),
      resolve: () => ({ name: self().name }),
      async run() {
        self();
        // The dialog itself when the app can open it; else the page it is on.
        if (typeof app?.mesh?.showPhoneInvite === "function") {
          await app.mesh.showPhoneInvite(); // whatever it answers (an invite's text) is dropped
          return { shown: true, where: ON_SCREEN, note: deps.audioOnly ? "\"Add a phone\" is open on the computer: it is finished there, with the new phone at hand. The code is not given here." : "The \"Add a phone\" dialog is open: the user chooses how the phone connects there and scans the QR code. The code is not given here." };
        }
        await showSettings();
        return { shown: true, where: ON_SCREEN, note: deps.audioOnly ? "Settings → Computers is open on the computer: a phone is added there, with it at hand. The code is not given here." : "Settings → Computers is open: the user presses \"Add a phone\" there and scans the QR code with the phone. The code is not given here." };
      } },
    { name: "pair_computer", area: "mesh", risk: "confirm", returnsUntrusted: false,
      description: "Pairs this computer with another one, by the name of a computer found on the network (list_computers) or its address (host or host:port), and the pairing code that the OTHER computer shows in its Settings → Computers, as the user said it. Both computers then control each other's sessions and terminals.",
      parameters: obj({
        computer: { type: "string", minLength: 1, maxLength: 300, description: "A found computer's name, or an address: host or host:port" },
        code: { type: "string", minLength: 4, maxLength: 80, description: "The other computer's pairing code, exactly as the user said it" }
      }, ["computer", "code"]),
      resolve({ computer: said }) { self(); mesh("pair"); return pairTarget(said); },
      // The address is what is dialled: it is shown beside the name a found computer gave itself.
      confirmText: (_args, _deps, to) => t("liveMode.confirm.pairComputer", { name: to.name === to.address ? to.name : `${to.name} (${to.address})` }),
      async run({ code }, _ctx, to) {
        self();
        if (!to || typeof to.address !== "string") throw new Error("This runs only on the user's confirmation. Call the tool again so they are asked.");
        const r = await mesh("pair")(to.address, code.trim());
        if (!r?.ok) throw new Error(String(r?.error || "The computer could not be paired."));
        return { paired: r.node?.name || to.name, already: r.node?.already === true || undefined };
      } },
    { name: "rename_this_computer", area: "mesh", risk: "act", returnsUntrusted: false,
      description: "Gives this computer another name, as the other computers and the phones show it. A paired computer is renamed on that computer itself, not from here.",
      parameters: obj({ name: { type: "string", minLength: 1, maxLength: 60 } }, ["name"]),
      async run({ name }) {
        const before = self().name;
        if (!name.trim()) throw new Error("name must not be empty.");
        const now = links.setSelf({ name: name.trim() }); // answers self(), code and all: only the name is taken
        return { renamed: before, name: now?.name || name.trim() };
      } },
    { name: "set_mesh_settings", area: "mesh", risk: "act", returnsUntrusted: false,
      description: "This computer's mesh settings: the port the other computers reach it on (changing it restarts the listener; computers that dial this one by its address must use the new port), and whether computers on the same network may find it by themselves (discoverable).",
      parameters: obj({ port: { type: "integer", minimum: 1, maximum: 65535 }, discoverable: { type: "boolean" } }),
      // On a phone a new port is critical: the server restarts and the phone is cut off, dialling the old one.
      ...(deps.audioOnly ? {
        confirmIf: ({ port }) => port !== undefined && port !== self().port,
        resolve: () => ({ name: self().name, was: self().port }),
        confirmText: ({ port }, _deps, r) => t("liveMode.confirm.meshPortPhone", { name: r.name, was: r.was, port })
      } : {}),
      async run({ port, discoverable }, ctx) {
        const me = self();
        if (deps.audioOnly && ctx?.confirmed) {
          soon(() => links.setSelf({ port, ...(discoverable === undefined ? {} : { discoverable }) }));
          return { port, note: GOODBYE };
        }
        if (port === undefined && discoverable === undefined) throw new Error("Nothing to change: give port or discoverable.");
        const now = links.setSelf({ ...(port === undefined ? {} : { port }), ...(discoverable === undefined ? {} : { discoverable }) });
        return { port: now?.port ?? port, discoverable: now?.discoverable !== false };
      } },
    { name: "set_mesh_proxy", area: "mesh", risk: "confirm", returnsUntrusted: false,
      description: "The HTTP proxy this computer's outgoing mesh links go through (http://host:port), for a network that lets nothing else out; an empty proxy connects directly again.",
      parameters: obj({ proxy: { type: "string", maxLength: 300, description: "http://host:port, or empty for none" } }, ["proxy"]),
      resolve({ proxy }) {
        self();
        const want = proxy.trim();
        if (want && !/^https?:\/\/[^\s/@]+(:\d{1,5})?\/?$/i.test(want)) throw new Error("The proxy must look like http://host:port.");
        return { proxy: want };
      },
      confirmText: (_args, _deps, r) => (r.proxy ? t("liveMode.confirm.meshProxy", { proxy: r.proxy }) : t("liveMode.confirm.meshProxyOff")),
      async run(_args, _ctx, r) {
        self();
        if (!r || typeof r.proxy !== "string") throw new Error("This runs only on the user's confirmation. Call the tool again so they are asked.");
        const want = r.proxy;
        links.setSelf({ proxy: want });
        return { proxy: want ? "set" : "none" };
      } },
    { name: "forget_computer", area: "mesh", risk: "confirm", returnsUntrusted: false,
      description: "Ends the pairing with a computer or a relay: it loses access to this computer and this one to it, and its projects leave the list here and on the connected computers. No file is deleted. Pairing again needs its code.",
      parameters: obj({ computer: COMPUTER }, ["computer"]),
      resolve({ computer: said }) { mesh("forget"); return recordOf(computer(said)); },
      confirmText: (_args, _deps, r) => t(callersRelay(r.id) ? "liveMode.confirm.forgetRelayPhone" : "liveMode.confirm.forgetComputer", { name: r.name }),
      async run(_args, _ctx, r) {
        const n = still(r, () => all().filter(x => x.kind !== "mobile"), "computer");
        if (callersRelay(n.id)) {
          soon(() => mesh("forget")(n.id));
          return { forgotten: nameOf(n), note: GOODBYE };
        }
        await mesh("forget")(n.id); // answers the page's state, this computer's code in it: dropped
        return { forgotten: nameOf(n) };
      } },
    { name: "forget_phone", area: "mesh", risk: "confirm", returnsUntrusted: false,
      description: "Ends the pairing with a phone, here and on every computer and relay this one is paired with: the phone loses its access. A computer that is not connected now is named in the result - the phone may still be paired there.",
      parameters: obj({ phone: { type: "string", minLength: 1, maxLength: 80, description: "The phone's name, from list_computers" } }, ["phone"]),
      resolve: ({ phone: said }) => recordOf(phone(said)),
      confirmText: (_args, _deps, r) => t(r.id === caller() ? "liveMode.confirm.forgetThisPhone" : "liveMode.confirm.forgetPhone", { name: r.name }),
      async run(_args, _ctx, rec) {
        const p = still(rec, phones, "phone");
        const forget = async () => (typeof app?.mesh?.forgetPhone === "function" ? (await app.mesh.forgetPhone(p.id))?.still : await links.forgetPhone(p.id));
        if (p.id === caller()) {
          soon(forget);
          return { forgotten: nameOf(p), note: GOODBYE };
        }
        const r = await forget();
        const left = (Array.isArray(r) ? r : []).map(String);
        return { forgotten: nameOf(p), stillPairedOn: left.length ? left : undefined };
      } },
    { name: "clone_project_to_computer", area: "mesh", risk: "act", returnsUntrusted: false,
      description: "\"Clone to…\": clones a project of this computer (its git origin) on a paired computer, in a terminal there that shows here, optionally on a new branch, and optionally starts an agent in the clone on a prompt. The folder there is ~/work/<project> unless one is given.",
      parameters: obj({
        project: PROJECT, computer: COMPUTER,
        folder: { type: "string", minLength: 1, maxLength: 4096, description: "The folder there, whole or from ~; default <home>/work/<project folder>" },
        branch: { type: "string", maxLength: 200, description: "A branch to make or check out there; omit for the repository's default" },
        base: { type: "string", maxLength: 200, description: "What a new branch starts from; default: the project's current branch here" },
        agent: { type: "string", enum: AGENTS, description: "Start this agent in the clone; omit for a plain shell" },
        prompt: { type: "string", maxLength: 20000, description: "What the agent should do there (needs agent)" },
        https: { type: "boolean", description: "Clone over HTTPS when the origin is an SSH address (for a computer without an SSH key at the git host)" }
      }, ["project", "computer"]),
      async run({ project, computer: said, folder, branch, base, agent, prompt, https }) {
        const n = computer(said, { online: true });
        const p = await find.project(project, "");
        const info = await app.projects.gitInfo(p.path);
        if (!info?.url) throw new Error(`${p.name} has no git origin, so there is nothing to clone from.`);
        if (prompt?.trim() && !agent) throw new Error("A prompt needs an agent: give agent too.");
        const url = https ? toHttps(info.url) : info.url;
        const home = String(app.remote.nodes().find(x => x.id === n.id)?.info?.home || "~").replace(/[\\/]+$/, "");
        const sep = home.includes("\\") ? "\\" : "/";
        const dir = folder?.trim() || `${home}${sep}work${sep}${p.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop()}`;
        const term = await app.remote.clone(n.id, { url, dir, branch: branch?.trim() || "", base: base?.trim() || info.branch || "", agent: agent || "", prompt: agent ? prompt?.trim() || "" : "" });
        return { cloning: true, project: p.name, computer: nameOf(n), folder: dir, branch: branch?.trim() || null, agent: agent || null, terminal: typeof term === "string" ? term : null,
          note: isSsh(url) ? "Over SSH: that computer needs its key at the git host (computer_setup_status). The terminal shows how it goes." : "The terminal shows how it goes." };
      } },
    { name: "computer_setup_status", area: "mesh", risk: "read", returnsUntrusted: true, source: "computer",
      description: "Whether a paired computer is ready to clone and work: git and its version, the git identity, whether it has an SSH key, the git hosts it trusts, the agents installed there.",
      parameters: obj({ computer: COMPUTER }, ["computer"]),
      async run({ computer: said }) {
        const n = computer(said, { online: true });
        const s = await links.call(n.id, "setup.status") || {};
        return { computer: nameOf(n), platform: s.platform || null, git: s.git || null,
          gitIdentity: s.gitIdentity?.name || s.gitIdentity?.email ? { name: s.gitIdentity.name || "", email: s.gitIdentity.email || "" } : null,
          hasSshKey: Boolean(s.sshKey), canMakeSshKey: Boolean(s.sshKeygen), trustedHosts: (Array.isArray(s.knownHosts) ? s.knownHosts : []).slice(0, 30).map(String),
          agents: (Array.isArray(s.agents) ? s.agents : []).slice(0, 10).map(String) };
      } },
    { name: "fix_computer_setup", area: "mesh", risk: "act", returnsUntrusted: false,
      description: "Makes a paired computer ready for git: generate_ssh_key (a new key when it has none; its public half is then copied from Settings → Computers → Setup to the git host), trust_git_host (adds a host such as github.com to its known hosts), set_git_identity (the name and e-mail its commits carry).",
      parameters: obj({
        computer: COMPUTER, action: { type: "string", enum: ["generate_ssh_key", "trust_git_host", "set_git_identity"] },
        host: { type: "string", maxLength: 253, description: "For trust_git_host" }, name: { type: "string", maxLength: 120, description: "For set_git_identity" },
        email: { type: "string", maxLength: 200, description: "For set_git_identity" }
      }, ["computer", "action"]),
      resolve({ computer: said, action, host, name, email }) {
        const n = computer(said, { online: true });
        if (action === "trust_git_host" && !host?.trim()) throw new Error("host is required for trust_git_host.");
        if (action === "set_git_identity" && (!name?.trim() || !email?.trim())) throw new Error("name and email are required for set_git_identity.");
        return { ...recordOf(n), action, host: host?.trim() || "", who: name?.trim() || "", email: email?.trim() || "" };
      },
      async run(_args, _ctx, rec) {
        const n = still(rec, () => all().filter(x => x.kind !== "mobile"), "computer"), { action, host, who: name, email } = rec;
        if (!links.online(n.id)) throw new Error(`The computer ${nameOf(n)} is not connected now.`);
        if (action === "generate_ssh_key") {
          await links.call(n.id, "setup.sshKey.generate", {});
          return { computer: nameOf(n), generated: true, note: "The public key is shown in Settings → Computers → Setup, to be added at the git host." };
        }
        if (action === "trust_git_host") {
          if (!host?.trim()) throw new Error("host is required for trust_git_host.");
          const r = await links.call(n.id, "setup.knownHosts.add", { host: host.trim() });
          return { computer: nameOf(n), trusted: r?.host || host.trim() };
        }
        if (!name?.trim() || !email?.trim()) throw new Error("name and email are required for set_git_identity.");
        const r = await links.call(n.id, "setup.gitIdentity.set", { name: name.trim(), email: email.trim() });
        return { computer: nameOf(n), gitIdentity: { name: r?.name || name.trim(), email: r?.email || email.trim() } };
      } }
  ];
};
