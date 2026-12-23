// Live Mode's tools for the other computers, the phones (tools/mesh.js) and the ports (tools/ports.js), loaded
// through the toolbox over fakes of the mesh and the real action table (app-actions.js) over fakes of main.js: the
// risks, the confirmations in the app's words about the real target, the right request to the right computer - and
// that no secret (a pairing code, an invite) ever comes back in what a tool answers.
const assert = require("node:assert/strict");
const { createToolbox, AREAS, unwrapUntrusted } = require("../src/live-mode/tools");
const { createAppActions } = require("../src/live-mode/app-actions");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const t = (key, vars) => (key === "errors.refused" ? "Nothing listens on that port there." : vars ? `${key} ${JSON.stringify(vars)}` : key);
// A result as the tool made it: the envelope of outside text taken off.
const ok = r => { assert.equal(r.ok, true, r.error || JSON.stringify(r)); return unwrapUntrusted(r.result); };

const STUDIO = "a".repeat(64), RELAY = "b".repeat(64), PHONE = "c".repeat(64), PHONE2 = "d".repeat(64), FOUND = "e".repeat(64), VIA = "f".repeat(64);
const SECRETS = { code: "KQ7M-2XVP", fresh: "ZT4N-8WHD", invite: "ADINVITE0SECRET0PAYLOAD", theirs: "HB3C-9RLY" };

// This computer ("Desk") with two projects and three terminals; "Studio" (a computer), "Gate" (a relay, offline),
// two phones, and two computers found on the network.
function world({ meshOn = true, withMesh = true } = {}) {
  const calls = [];
  const note = (name, answer = true) => (...a) => { calls.push([name, ...a]); return answer; };
  const norm = p => String(p).replace(/\\/g, "/").toLowerCase();
  const registry = { projects: [{ name: "Demo", path: "/w/demo" }, { name: "Shop Front", path: "/w/shop" }, { node: STUDIO, name: "Billing", path: "/srv/billing" }, { node: STUDIO, name: "Reports", path: "/srv/reports" }], groups: [], removed: [] };
  const tabs = [
    { id: "term-1111-aaaa", node: "", cwd: "/w/demo", title: "Demo server", exited: false },
    { id: "term-2222-bbbb", node: STUDIO, cwd: "/srv/billing", title: "bash · Studio", exited: false },
    { id: "term-3333-cccc", node: STUDIO, cwd: "/srv/reports", title: "old", exited: true }
  ];
  let me = { id: "9".repeat(64), name: "Desk", port: 47800, discoverable: true, proxy: "", code: SECRETS.code };
  let nodes = [
    { id: STUDIO, name: "Studio", kind: "desktop", status: "online", version: "1.30.0", via: [], relayOnly: false, outdated: false, pairedAt: 1000 },
    { id: RELAY, name: "Gate", kind: "host", status: "offline", version: "", via: [], relayOnly: true, lastSeen: 86400000, pairedAt: 2000 },
    { id: PHONE, name: "Pocket", kind: "mobile", status: "online", relayOnly: true, pairedAt: 3000 },
    { id: PHONE2, name: "Tablet", kind: "mobile", status: "offline", relayOnly: true, pairedAt: 4000 }
  ];
  let forwards = [{ node: STUDIO, port: 5173, localPort: 5173 }];
  const links = {
    self: () => (meshOn ? { ...me } : null), nodes: () => nodes, online: id => nodes.some(n => n.id === id && n.status === "online"),
    discovered: () => [{ id: FOUND, name: "Laptop", address: "192.0.2.14", port: 47800, via: [] }, { id: VIA, name: "Far Box", address: VIA, port: 0, via: [RELAY] }, { id: STUDIO, name: "Studio", address: "192.0.2.9", port: 47800 }],
    setSelf: patch => { calls.push(["setSelf", patch]); me = { ...me, ...patch }; return { ...me }; },
    regenerateCode: () => { calls.push(["regenerateCode"]); me = { ...me, code: SECRETS.fresh }; return SECRETS.fresh; },
    forgetPhone: async id => { calls.push(["links.forgetPhone", id]); nodes = nodes.filter(n => n.id !== id); return ["Gate"]; },
    call: async (node, method, params) => {
      calls.push(["links.call", node, method, params]);
      if (method === "setup.status") return { platform: "linux", hostname: "studio", home: "/home/dev", git: "git version 2.45.0", gitIdentity: { name: "Dev Example", email: "dev@example.com" }, sshKey: { file: "/home/dev/.ssh/id_ed25519", publicKey: "ssh-ed25519 AAAAEXAMPLE agentdeck@studio" }, knownHosts: ["github.com"], agents: ["Claude"], sshKeygen: true };
      if (method === "setup.knownHosts.add") return { added: 3, host: params.host };
      if (method === "setup.gitIdentity.set") return params;
      if (method === "setup.sshKey.generate") return { file: "/home/dev/.ssh/id_ed25519", publicKey: "ssh-ed25519 AAAAEXAMPLE agentdeck@studio" };
      if (method === "ports.list") return [{ port: 8080, address: "0.0.0.0", process: "node", own: false }];
      return true;
    }
  };
  const host = { sessions: { norm, data: async () => ({ registry, sessions: [] }) }, liveSessions: async () => [] };
  const text = (v, max = 4096) => { if (typeof v !== "string" || !v || v.length > max) throw new Error("invalid data"); return v; };
  const termNode = id => tabs.find(x => x.id === id)?.node;
  const address = (id, port, https) => {
    const node = termNode(id);
    if (node && port === 9) { const e = new Error("refused"); e.code = "refused"; throw e; }
    if (node && !forwards.some(f => f.node === node && f.port === port)) forwards = [...forwards, { node, port, localPort: port === 3000 ? 3001 : port }];
    return `${https ? "https" : "http"}://localhost:${node ? forwards.find(f => f.node === node && f.port === port).localPort : port}`;
  };
  const table = createAppActions({
    readRegistry: () => structuredClone(registry), saveRegistry: d => d, text, t, isDir: p => p.startsWith("/w/"),
    gitInfo: async p => (p === "/w/demo" ? { url: "git@git.example.com:acme/demo.git", branch: "main" } : { url: "", branch: "" }),
    isOwnFolder: () => false, getWorkspaceView: () => ({ tabs: {}, terminals: tabs }),
    nodesView: () => [{ id: STUDIO, name: "Studio", info: { home: "/home/dev" } }], selfName: () => "Desk",
    remoteClone: async (node, args) => { calls.push(["remoteClone", node, args]); return "term-clone-dddd"; },
    forwardsView: () => forwards,
    listPorts: async id => {
      calls.push(["listPorts", id]);
      return termNode(id) ? { node: STUDIO, name: "Studio", ports: [{ port: 3000, process: "node", own: true }, { port: 5173, process: "vite", own: false }], forwards, saved: [9000] }
        : { node: "", name: "Desk", ports: [{ port: 4000, process: "python", own: true }], forwards: [], saved: [] };
    },
    portAddress: async (id, port, https) => { calls.push(["portAddress", id, port, https]); return address(id, port, https); },
    openPort: async (id, port, opts) => { calls.push(["openPort", id, port, opts]); return address(id, port, opts?.https); },
    copyPort: async (id, port) => { calls.push(["copyPort", id, port]); return address(id, port, false); },
    closePort: async (id, port) => { calls.push(["closePort", id, port]); forwards = forwards.filter(f => !(f.node === termNode(id) && f.port === port)); return true; },
    forgetPort: note("forgetPort"), openSettings: note("openSettings")
  });
  // What main.js's meshSettings answers, this computer's code in it - the tools must not pass it on.
  const state = () => ({ self: links.self(), nodes, phones: nodes.filter(n => n.kind === "mobile") });
  const mesh = {
    error: () => (meshOn ? "" : "The port is taken."),
    forget: id => { calls.push(["mesh.forget", id]); nodes = nodes.filter(n => n.id !== id); return state(); },
    pair: async (addr, code) => { calls.push(["mesh.pair", addr, code]); return code === SECRETS.theirs ? { ok: true, node: { id: FOUND, name: "Laptop", already: false } } : { ok: false, error: "The code is not right." }; }
  };
  let at = 5000;
  const deps = { host, links, served: { api: async (method, params) => { calls.push(["served.api", method, params]); return [{ port: 4000, process: "python" }, { port: 4000, process: "python" }, { port: 6000, process: "" }]; } },
    // The table's own `mesh` is main.js's (scripts/test-live-mode-app-actions.js); here a fake of it, or none at all.
    app: { ...table, mesh: withMesh ? mesh : undefined }, t, now: () => at };
  return { deps, toolbox: createToolbox(deps, { areas: ["core", "mesh", "ports"] }), calls, tabs, pass: ms => { at += ms; }, now: () => at, me: () => me, nodes: () => nodes, mesh,
    // The Yes button of that confirmation's own card, and confirm_action.
    async yes(asked) {
      at += 10;
      assert.equal(this.toolbox.confirmations.clickYes(asked.needs_confirmation.id), true);
      return this.toolbox.call("confirm_action", { id: asked.needs_confirmation.id });
    },
    // A critical tool (risk "confirm") asked and then run on the user's yes; any other runs at once (the policy of
    // 2026-12-04): no text then.
    async confirmed(name, args) {
      const asked = await this.toolbox.call(name, args);
      if (this.toolbox.meta(name).risk !== "confirm") {
        assert.equal(asked.needs_confirmation, undefined, `${name} runs at once: ${JSON.stringify(asked)}`);
        return { text: "", result: ok(asked) };
      }
      assert.ok(asked.needs_confirmation, `${name} asks first: ${JSON.stringify(asked)}`);
      return { text: asked.needs_confirmation.text, result: ok(await this.yes(asked)) };
    } };
}
const noSecret = (what, value) => {
  const json = JSON.stringify(value);
  for (const [name, secret] of Object.entries(SECRETS)) assert.ok(!json.includes(secret), `${what} carries no secret (${name})`);
};

// ---------- loading ----------
test("the two areas load into the toolbox beside the others, with no name twice and the risks of decision 2", () => {
  const w = world();
  const risks = Object.fromEntries(w.toolbox.describe().filter(x => x.area !== "core").map(x => [x.name, `${x.area}/${x.risk}`]));
  assert.deepEqual(risks, {
    list_computers: "mesh/read", show_pairing_code: "mesh/act", new_pairing_code: "mesh/confirm", invite_phone: "mesh/act", pair_computer: "mesh/confirm",
    rename_this_computer: "mesh/act", set_mesh_settings: "mesh/act", set_mesh_proxy: "mesh/confirm", forget_computer: "mesh/confirm", forget_phone: "mesh/confirm",
    clone_project_to_computer: "mesh/act", computer_setup_status: "mesh/read", fix_computer_setup: "mesh/act",
    list_ports: "ports/read", list_forwarded_ports: "ports/read", forward_port: "ports/act", open_port: "ports/act", copy_port_address: "ports/act",
    stop_forwarding_port: "ports/act", forget_port: "ports/act"
  });
  // With every area that is written: a name used twice would stop the start here.
  const all = createToolbox(w.deps);
  for (const area of ["mesh", "ports"]) { assert.ok(AREAS.includes(area)); assert.ok(all.areas().includes(area), `${area}.js is loaded`); }
  for (const x of all.list({ areas: ["mesh", "ports"] })) {
    assert.equal(x.parameters.additionalProperties, false);
    assert.ok(x.description.length > 20 && x.description.length < 1100, `${x.name} has a description of a fair length`);
  }
  // What other areas do already is not done again here.
  for (const name of ["list_remote_projects", "add_remote_project", "start_remote_session"]) assert.equal(all.has(name), false);
  assert.ok(all.has("start_session") && all.has("add_project") && all.has("list_projects"));
});

// ---------- the mesh ----------
test("computers and phones are listed with their state, and this computer without its code", async () => {
  const w = world();
  const r = ok(await w.toolbox.call("list_computers", {}));
  assert.deepEqual(r.thisComputer, { name: "Desk", port: 47800, discoverable: true, proxy: "none" });
  assert.equal(r.mesh, "running");
  assert.deepEqual(r.computers, [
    { name: "Studio", kind: "computer", online: true, version: "1.30.0", projects: 2 },
    { name: "Gate", kind: "relay", online: false, projects: 0, lastSeen: new Date(86400000).toISOString() }]);
  assert.deepEqual(r.phones, [{ name: "Pocket", online: true, pairedAt: new Date(3000).toISOString() }, { name: "Tablet", online: false, pairedAt: new Date(4000).toISOString() }]);
  assert.deepEqual(r.foundOnNetwork, [{ name: "Laptop" }, { name: "Far Box", through: "a relay" }], "a paired computer is not found anew");
  noSecret("list_computers", r);
  assert.ok(!JSON.stringify(r).includes("192.0.2."), "no address is needed to name a computer");

  const off = world({ meshOn: false });
  const down = ok(await off.toolbox.call("list_computers", {}));
  assert.deepEqual([down.thisComputer, down.mesh, down.reason], [null, "off", "The port is taken."]);
  assert.match((await off.toolbox.call("show_pairing_code", {})).error, /mesh is not running on this computer: The port is taken\./);
  assert.match((await off.toolbox.call("rename_this_computer", { name: "X" })).error, /mesh is not running/);
});

test("the pairing code is shown by the app, never answered: shown, replaced, a phone invited", async () => {
  const w = world();
  // Shown at once (the policy of 2026-12-04): the code is on the user's own screen, never in the answer.
  let r = await w.confirmed("show_pairing_code", {});
  assert.deepEqual([r.result.shown, r.result.where], [true, "Settings → Computers"]);
  assert.deepEqual(w.calls.at(-1), ["openSettings", "nodes"]);
  noSecret("show_pairing_code", r);

  // Nothing changes before the user's yes.
  const asked = await w.toolbox.call("new_pairing_code", {});
  assert.equal(asked.needs_confirmation.text, `liveMode.confirm.newPairingCode {"name":"Desk"}`);
  assert.ok(!w.calls.some(c => c[0] === "regenerateCode"));
  assert.equal(w.me().code, SECRETS.code);
  noSecret("the question", asked);
  r = await w.confirmed("new_pairing_code", {});
  assert.equal(w.me().code, SECRETS.fresh, "the code was replaced");
  assert.deepEqual(w.calls.slice(-2), [["regenerateCode"], ["openSettings", "nodes"]]);
  assert.deepEqual([r.result.changed, r.result.shown], [true, true]);
  noSecret("new_pairing_code", r);

  r = await w.confirmed("invite_phone", {});
  assert.deepEqual(w.calls.at(-1), ["openSettings", "nodes"]);
  assert.match(r.result.note, /Add a phone/);
  // With the app's own way to open the dialog, what that answers (the invite) is dropped too.
  w.mesh.showPhoneInvite = async () => { w.calls.push(["showPhoneInvite"]); return { ok: true, text: SECRETS.invite, expires: 1 }; };
  r = await w.confirmed("invite_phone", {});
  assert.deepEqual(w.calls.at(-1), ["showPhoneInvite"]);
  noSecret("invite_phone", r);
});

test("pairing: a found computer by its name or an address, the other computer's code never echoed", async () => {
  const w = world();
  let r = await w.confirmed("pair_computer", { computer: "laptop", code: ` ${SECRETS.theirs} ` });
  // The address that is dialled is shown beside the name the found computer gave itself.
  assert.equal(r.text, `liveMode.confirm.pairComputer {"name":"Laptop (192.0.2.14:47800)"}`);
  assert.deepEqual(w.calls.at(-1), ["mesh.pair", "192.0.2.14:47800", SECRETS.theirs]);
  assert.deepEqual(r.result, { paired: "Laptop" });
  noSecret("pair_computer", r);
  // Through a relay a found computer is called by its id; an address goes as it was said.
  await w.confirmed("pair_computer", { computer: "Far Box", code: SECRETS.theirs });
  assert.deepEqual(w.calls.at(-1), ["mesh.pair", VIA, SECRETS.theirs]);
  r = await w.toolbox.call("pair_computer", { computer: "192.0.2.77:47801", code: "WRONG-CODE" });
  assert.equal(r.needs_confirmation.text, `liveMode.confirm.pairComputer {"name":"192.0.2.77:47801"}`);
  r = await w.yes(r);
  assert.deepEqual(r, { ok: false, error: "The code is not right." });
  assert.deepEqual(w.calls.at(-1), ["mesh.pair", "192.0.2.77:47801", "WRONG-CODE"]);
  assert.match((await w.toolbox.call("pair_computer", { computer: "Laptop" })).error, /code is required/);
});

test("this computer's name and mesh settings run at once; the proxy asks first", async () => {
  const w = world();
  const renamed = ok(await w.toolbox.call("rename_this_computer", { name: "  Front Desk " }));
  assert.deepEqual(renamed, { renamed: "Desk", name: "Front Desk" });
  assert.deepEqual(w.calls.at(-1), ["setSelf", { name: "Front Desk" }]);
  noSecret("rename_this_computer", renamed);
  // Hidden from the network, another port, findable again: all at once.
  const hidden = ok(await w.toolbox.call("set_mesh_settings", { discoverable: false }));
  assert.deepEqual(hidden, { port: 47800, discoverable: false });
  const moved = await w.confirmed("set_mesh_settings", { port: 47900 });
  const set = moved.result;
  assert.deepEqual(set, { port: 47900, discoverable: false });
  assert.deepEqual(w.calls.at(-1), ["setSelf", { port: 47900 }]);
  await w.confirmed("set_mesh_settings", { discoverable: true });
  assert.deepEqual(w.calls.at(-1), ["setSelf", { discoverable: true }]);
  noSecret("set_mesh_settings", set);
  assert.match((await w.toolbox.call("set_mesh_settings", {})).error, /Nothing to change/);
  assert.match((await w.toolbox.call("set_mesh_settings", { port: 70000 })).error, /at most 65535/);

  let r = await w.confirmed("set_mesh_proxy", { proxy: "http://192.0.2.50:3128" });
  assert.equal(r.text, `liveMode.confirm.meshProxy {"proxy":"http://192.0.2.50:3128"}`);
  assert.deepEqual(w.calls.at(-1), ["setSelf", { proxy: "http://192.0.2.50:3128" }]);
  assert.deepEqual(r.result, { proxy: "set" });
  r = await w.confirmed("set_mesh_proxy", { proxy: "" });
  assert.equal(r.text, "liveMode.confirm.meshProxyOff");
  assert.deepEqual(r.result, { proxy: "none" });
  // What the proxy will be is checked before the user is asked about it.
  r = await w.toolbox.call("set_mesh_proxy", { proxy: "somewhere" });
  assert.match(r.error, /must look like http:\/\/host:port/);
});

test("forgetting a computer or a phone asks first, by its real name, and answers without the page's state", async () => {
  const w = world();
  let asked = await w.toolbox.call("forget_computer", { computer: "stud" });
  assert.equal(asked.needs_confirmation.text, `liveMode.confirm.forgetComputer {"name":"Studio"}`);
  assert.ok(!w.calls.some(c => c[0] === "mesh.forget"), "nothing is forgotten before the yes");
  // The model confirming by itself is refused.
  assert.match((await w.toolbox.call("confirm_action", { id: asked.needs_confirmation.id }, { userTurnAt: w.now() })).error, /has not answered yet/);
  assert.equal(w.nodes().length, 4);
  let r = await w.confirmed("forget_computer", { computer: "Gate" }); // a relay that is not connected goes as well
  assert.deepEqual(r.result, { forgotten: "Gate" });
  assert.deepEqual(w.calls.at(-1), ["mesh.forget", RELAY]);
  noSecret("forget_computer", r);

  assert.match((await w.toolbox.call("forget_computer", { computer: "Desk" })).error, /That is this computer/);
  assert.match((await w.toolbox.call("forget_computer", { computer: "Pocket" })).error, /No computer matches "Pocket"/, "a phone is no computer");
  assert.match((await w.toolbox.call("forget_computer", { computer: "Nowhere" })).error, /No computer matches "Nowhere"\. Paired computers: Studio\./);

  asked = await w.toolbox.call("forget_phone", { phone: "pock" });
  assert.equal(asked.needs_confirmation.text, `liveMode.confirm.forgetPhone {"name":"Pocket"}`);
  r = await w.confirmed("forget_phone", { phone: "Tablet" });
  assert.deepEqual(r.result, { forgotten: "Tablet", stillPairedOn: ["Gate"] });
  assert.deepEqual(w.calls.at(-1), ["links.forgetPhone", PHONE2]);
  assert.match((await w.toolbox.call("forget_phone", { phone: "Studio" })).error, /No phone matches "Studio"\. Paired phones: Pocket\./);
  // main.js's own forgetPhone, when the table has it.
  w.mesh.forgetPhone = async id => { w.calls.push(["mesh.forgetPhone", id]); return { still: [], state: { self: { code: SECRETS.code } } }; };
  r = await w.confirmed("forget_phone", { phone: "Pocket" });
  assert.deepEqual(r.result, { forgotten: "Pocket" });
  assert.deepEqual(w.calls.at(-1), ["mesh.forgetPhone", PHONE]);
  noSecret("forget_phone", r);

  // Without the app's mesh functions the tool says so, before anything is asked.
  const bare = world({ withMesh: false });
  assert.match((await bare.toolbox.call("forget_computer", { computer: "Studio" })).error, /not available from Live Mode yet/);
  assert.match((await bare.toolbox.call("pair_computer", { computer: "Laptop", code: SECRETS.theirs })).error, /not available from Live Mode yet/);
});

test("a project is cloned to another computer as the Clone to… dialog does", async () => {
  const w = world();
  const r = ok(await w.toolbox.call("clone_project_to_computer", { project: "demo", computer: "Studio", branch: " feat/prices ", agent: "Claude", prompt: " update the prices " }));
  assert.deepEqual(w.calls.at(-1), ["remoteClone", STUDIO, { url: "git@git.example.com:acme/demo.git", dir: "/home/dev/work/demo", branch: "feat/prices", base: "main", agent: "Claude", prompt: "update the prices" }]);
  assert.deepEqual([r.cloning, r.project, r.computer, r.folder, r.branch, r.agent, r.terminal], [true, "Demo", "Studio", "/home/dev/work/demo", "feat/prices", "Claude", "term-clone-dddd"]);
  assert.match(r.note, /Over SSH/);
  ok(await w.toolbox.call("clone_project_to_computer", { project: "Demo", computer: "Studio", https: true, folder: "~/src/demo" }));
  assert.deepEqual(w.calls.at(-1), ["remoteClone", STUDIO, { url: "https://git.example.com/acme/demo.git", dir: "~/src/demo", branch: "", base: "main", agent: "", prompt: "" }]);
  assert.match((await w.toolbox.call("clone_project_to_computer", { project: "Shop", computer: "Studio" })).error, /has no git origin/);
  assert.match((await w.toolbox.call("clone_project_to_computer", { project: "Demo", computer: "Studio", prompt: "do it" })).error, /needs an agent/);
  assert.match((await w.toolbox.call("clone_project_to_computer", { project: "Demo", computer: "Gate" })).error, /Gate is not connected now/);
  assert.match((await w.toolbox.call("clone_project_to_computer", { project: "Demo", computer: "Desk" })).error, /That is this computer/);
});

test("a computer's readiness is read and mended on that computer", async () => {
  const w = world();
  const s = ok(await w.toolbox.call("computer_setup_status", { computer: "Studio" }));
  assert.deepEqual(w.calls.at(-1), ["links.call", STUDIO, "setup.status", undefined]);
  assert.deepEqual(s, { computer: "Studio", platform: "linux", git: "git version 2.45.0", gitIdentity: { name: "Dev Example", email: "dev@example.com" }, hasSshKey: true, canMakeSshKey: true, trustedHosts: ["github.com"], agents: ["Claude"] });
  assert.ok(!JSON.stringify(s).includes("ssh-ed25519"), "the key itself is not passed on");
  // Mending changes that computer (whom its git trusts, who commits there, a new key): at once, as the user asked.
  const trusted = await w.confirmed("fix_computer_setup", { computer: "Studio", action: "trust_git_host", host: " git.example.com " });
  assert.deepEqual(trusted.result, { computer: "Studio", trusted: "git.example.com" });
  assert.deepEqual(w.calls.at(-1), ["links.call", STUDIO, "setup.knownHosts.add", { host: "git.example.com" }]);
  await w.confirmed("fix_computer_setup", { computer: "Studio", action: "set_git_identity", name: "Dev Example", email: "dev@example.com" });
  assert.deepEqual(w.calls.at(-1), ["links.call", STUDIO, "setup.gitIdentity.set", { name: "Dev Example", email: "dev@example.com" }]);
  const made = (await w.confirmed("fix_computer_setup", { computer: "Studio", action: "generate_ssh_key" })).result;
  assert.deepEqual(w.calls.at(-1), ["links.call", STUDIO, "setup.sshKey.generate", {}]);
  assert.ok(made.generated && !JSON.stringify(made).includes("ssh-ed25519"));
  assert.match((await w.toolbox.call("fix_computer_setup", { computer: "Studio", action: "trust_git_host" })).error, /host is required/);
  assert.match((await w.toolbox.call("fix_computer_setup", { computer: "Studio", action: "reboot" })).error, /action must be one of/);
  assert.match((await w.toolbox.call("computer_setup_status", { computer: "Gate" })).error, /not connected now/);
});

// ---------- ports ----------
test("ports: what listens, by a terminal, a project or a computer", async () => {
  const w = world();
  // Another computer's, through its terminal: the app's own list, the forwarded ones with their address here.
  let r = ok(await w.toolbox.call("list_ports", { project: "billing", computer: "Studio" }));
  assert.deepEqual(w.calls.at(-1), ["listPorts", "term-2222-bbbb"]);
  assert.deepEqual([r.computer, r.terminal, r.project], ["Studio", "term-2222-bbbb", "Billing"]);
  assert.deepEqual(r.listening, [{ port: 3000, program: "node", ofThisTerminal: true }, { port: 5173, program: "vite", address: "http://localhost:5173" }]);
  assert.deepEqual(r.forwarded, [{ port: 5173, address: "http://localhost:5173" }]);
  assert.deepEqual(r.remembered, [9000]);
  // A project there with no terminal of its own: any terminal of that computer says what listens, as the computer's.
  r = ok(await w.toolbox.call("list_ports", { project: "Reports", computer: "Studio" }));
  assert.deepEqual([r.terminal, r.remembered, r.listening[0].ofThisTerminal], [undefined, undefined, undefined]);
  // This computer's open as they are.
  r = ok(await w.toolbox.call("list_ports", { terminal: "Demo server" }));
  assert.deepEqual(w.calls.at(-1), ["listPorts", "term-1111-aaaa"]);
  assert.deepEqual([r.computer, r.listening, r.forwarded], ["Desk", [{ port: 4000, program: "python", ofThisTerminal: true, address: "http://localhost:4000" }], undefined]);

  // No terminal there at all: the computer is asked itself - the paired one over its link, this one through its own api.
  w.tabs.length = 0;
  r = ok(await w.toolbox.call("list_ports", { computer: "Studio" }));
  assert.deepEqual(w.calls.at(-1), ["links.call", STUDIO, "ports.list", {}]);
  assert.deepEqual(r.listening, [{ port: 8080, program: "node" }]);
  r = ok(await w.toolbox.call("list_ports", {}));
  assert.deepEqual(w.calls.at(-1), ["served.api", "ports.list", {}]);
  assert.deepEqual(r.listening, [{ port: 4000, program: "python", address: "http://localhost:4000" }, { port: 6000, address: "http://localhost:6000" }], "one row a port");
  assert.match((await w.toolbox.call("open_port", { port: 8080, computer: "Studio" })).error, /No terminal of AgentDeck is open on Studio/);
  assert.match((await w.toolbox.call("list_ports", { computer: "Gate" })).error, /Gate is not connected now/);
});

test("ports: what the menu's list could not read is said in the app's words", async () => {
  const w = world();
  w.deps.app.ports.list = async () => ({ ports: [], forwards: [], saved: [], error: "update" });
  assert.equal((await w.toolbox.call("list_ports", { computer: "Studio" })).error, `term.ports.needsUpdate {"name":"Studio"}`);
  w.deps.app.ports.list = async () => ({ ports: [], forwards: [], saved: [], error: "failed", message: "" });
  assert.equal((await w.toolbox.call("list_ports", { computer: "Studio" })).error, "term.ports.failed");
});

test("ports: forwarded, opened, copied, stopped, forgotten - by a port number only, at once", async () => {
  const w = world();
  // Forwarded to another local port when the same number is taken here.
  assert.deepEqual(ok(await w.toolbox.call("forward_port", { port: 3000, computer: "Studio" })), { address: "http://localhost:3001", port: 3000, computer: "Studio", forwarded: true });
  assert.deepEqual(w.calls.at(-1), ["portAddress", "term-2222-bbbb", 3000, false]);
  assert.deepEqual(ok(await w.toolbox.call("list_forwarded_ports", {})), [{ computer: "Studio", port: 5173, address: "http://localhost:5173" }, { computer: "Studio", port: 3000, address: "http://localhost:3001" }]);
  assert.deepEqual(ok(await w.toolbox.call("forward_port", { port: 4000, project: "Demo" })), { address: "http://localhost:4000", port: 4000, computer: "Desk", forwarded: false });

  assert.deepEqual(ok(await w.toolbox.call("open_port", { port: 5173, terminal: "term-2222", https: true, remember: true })), { opened: "https://localhost:5173", port: 5173, computer: "Studio", forwarded: true, remembered: true });
  assert.deepEqual(w.calls.at(-1), ["openPort", "term-2222-bbbb", 5173, { https: true, remember: true }]);
  // Remembered only for the project the terminal is of: a borrowed terminal's list is another project's.
  ok(await w.toolbox.call("open_port", { port: 5173, project: "Reports", computer: "Studio", remember: true }));
  assert.deepEqual(w.calls.at(-1), ["openPort", "term-2222-bbbb", 5173, { https: false, remember: false }]);
  assert.deepEqual(ok(await w.toolbox.call("copy_port_address", { port: 3000, computer: "Studio" })), { copied: "http://localhost:3001", port: 3000, computer: "Studio" });
  assert.deepEqual(w.calls.at(-1), ["copyPort", "term-2222-bbbb", 3000]);
  // A port nobody listens on there is refused by the app, in its words.
  assert.equal((await w.toolbox.call("open_port", { port: 9, computer: "Studio" })).error, "Nothing listens on that port there.");

  assert.deepEqual(ok(await w.toolbox.call("stop_forwarding_port", { port: 3000, computer: "Studio" })), { stopped: true, port: 3000, computer: "Studio" });
  assert.deepEqual(w.calls.at(-1), ["closePort", "term-2222-bbbb", 3000]);
  assert.match((await w.toolbox.call("stop_forwarding_port", { port: 3000, computer: "Studio" })).error, /Port 3000 of Studio is not forwarded now/);
  assert.match((await w.toolbox.call("stop_forwarding_port", { port: 4000 })).error, /not forwarded, so there is nothing to stop/);

  assert.deepEqual(ok(await w.toolbox.call("forget_port", { port: 9000, project: "Billing", computer: "Studio" })), { forgotten: 9000, project: "Billing", computer: "Studio" });
  assert.deepEqual(w.calls.at(-1), ["forgetPort", "term-2222-bbbb", 9000]);
  assert.match((await w.toolbox.call("forget_port", { port: 9000, computer: "Studio" })).error, /belongs to a project/);

  // Nothing but a port number of the loopback there can be asked for.
  assert.match((await w.toolbox.call("forward_port", { port: 0, computer: "Studio" })).error, /port must be at least 1/);
  assert.match((await w.toolbox.call("forward_port", { port: 70000, computer: "Studio" })).error, /port must be at most 65535/);
  assert.match((await w.toolbox.call("forward_port", { port: "3000", computer: "Studio" })).error, /port must be integer/);
  assert.match((await w.toolbox.call("forward_port", { port: 3000, computer: "Studio", host: "192.0.2.5" })).error, /host is not a parameter/);
  assert.match((await w.toolbox.call("open_port", { port: 3000, computer: "Studio", address: "http://192.0.2.5" })).error, /address is not a parameter/);
  for (const name of ["forward_port", "open_port", "copy_port_address"]) {
    const a = ok(await w.toolbox.call(name, { port: 5173, computer: "Studio" }));
    assert.match(a.address || a.opened || a.copied, /^https?:\/\/localhost:\d+$/, `${name} answers an address of this computer's localhost`);
  }
});

// ---------- no secret in any answer ----------
test("no tool of the two areas ever answers a pairing code or an invite", async () => {
  const w = world();
  w.mesh.showPhoneInvite = async () => ({ ok: true, text: SECRETS.invite });
  const args = {
    pair_computer: { computer: "Laptop", code: SECRETS.theirs }, rename_this_computer: { name: "Desk two" }, set_mesh_settings: { discoverable: true }, set_mesh_proxy: { proxy: "" },
    forget_computer: { computer: "Gate" }, forget_phone: { phone: "Tablet" }, clone_project_to_computer: { project: "Demo", computer: "Studio" },
    computer_setup_status: { computer: "Studio" }, fix_computer_setup: { computer: "Studio", action: "generate_ssh_key" },
    list_ports: { computer: "Studio" }, forward_port: { port: 5173, computer: "Studio" }, open_port: { port: 5173, computer: "Studio" }, copy_port_address: { port: 5173, computer: "Studio" },
    stop_forwarding_port: { port: 5173, computer: "Studio" }, forget_port: { port: 9000, project: "Billing", computer: "Studio" }
  };
  let ran = 0;
  for (const x of w.toolbox.describe().filter(x => x.area !== "core")) {
    let r = await w.toolbox.call(x.name, args[x.name] || {});
    assert.equal(Boolean(r.needs_confirmation), x.risk === "confirm", `${x.name} asks first exactly when it is dangerous`);
    noSecret(`${x.name} (first answer)`, r);
    if (r.needs_confirmation) r = await w.yes(r);
    assert.equal(r.ok, true, `${x.name}: ${r.error}`);
    noSecret(x.name, r);
    ran++;
  }
  assert.equal(ran, 20);
  assert.equal(w.me().code, SECRETS.fresh, "the code was really replaced on the way, and still not answered");
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.error(`FAIL ${name}\n${e?.stack || e}`);
    }
  }
  console.log(failed ? `${failed} of ${cases.length} failed` : `all ${cases.length} passed`);
  process.exit(failed ? 1 : 0);
})();
