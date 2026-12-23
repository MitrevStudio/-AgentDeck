// Live Mode tools: the "Ports" menu of a terminal (docs/PORT-FORWARDING.md) - what listens on the terminal's
// computer, a port of another computer forwarded to this one, its address opened in the browser or copied, a forward
// stopped, a port typed by hand forgotten.
//
// The app's actions go by a terminal (live-mode/app-actions.js `ports`: main.js finds its computer and builds every
// address), so a tool finds one first: the terminal that was named, else one open in the named project, else any
// open on the named computer. Only a port number is ever taken: the address is always this computer's localhost, and
// what is reached is the other computer's loopback - nothing else can be asked for here, as in the app.
const { obj } = require("./index");

const COMPUTER = { type: "string", maxLength: 80, description: "The name of a paired computer; omit for this computer" };
const PROJECT = { type: "string", minLength: 1, maxLength: 1000, description: "A project's name (a part of it will do) or its path" };
const TERMINAL = { type: "string", minLength: 1, maxLength: 200, description: "A terminal's id from list_terminals (or its title)" };
const PORT = { type: "integer", minimum: 1, maximum: 65535, description: "The port number on that computer" };
const WHERE = { terminal: TERMINAL, project: PROJECT, computer: COMPUTER };
const LISTED_MAX = 60;

module.exports = deps => {
  const { find, app, t } = deps;
  const nameOf = node => (node ? find.nodeName(node) : find.selfName() || "this computer");
  // -> { node, term (a terminal there, or null), exact: the terminal is the one meant (named, or of the project) }.
  async function target({ terminal, project, computer }) {
    const asked = computer === undefined ? undefined : find.computer(computer);
    if (terminal !== undefined) {
      const x = find.terminal(terminal, asked);
      return { node: x.node || "", term: x, exact: true };
    }
    const node = asked ?? "";
    const open = find.terminals().filter(x => (x.node || "") === node && !x.exited);
    if (project === undefined) return { node, term: open[0] || null, exact: false };
    const p = await find.project(project, node);
    const own = open.find(x => find.inFolder(x.cwd, p.path, node));
    return { node, term: own || open[0] || null, exact: Boolean(own), project: p.name };
  }
  // The same, for what the app does only through a terminal.
  async function withTerminal(args) {
    const x = await target(args);
    if (!x.term) throw new Error(`No terminal of AgentDeck is open on ${nameOf(x.node)}, and the ports go by a terminal: open_terminal opens one there.`);
    return x;
  }
  const local = (node, forwards, port) => (node ? forwards.find(f => f.node === node && f.port === port)?.localPort : port);
  const addressOf = localPort => `http://localhost:${localPort}`;
  // One row a port, the terminal's own first (main.js cleanPorts does the same for the menu).
  function rows(list) {
    const by = new Map();
    for (const x of Array.isArray(list) ? list : []) {
      if (!Number.isInteger(x?.port) || x.port < 1 || x.port > 65535) continue;
      const row = by.get(x.port) || { port: x.port, process: "", own: false };
      if (!row.process && typeof x.process === "string") row.process = x.process.slice(0, 80);
      row.own = row.own || x.own === true;
      by.set(x.port, row);
    }
    return [...by.values()].sort((a, b) => b.own - a.own || a.port - b.port);
  }

  return [
    { name: "list_ports", area: "ports", risk: "read", returnsUntrusted: "names", source: "computer",
      description: "The ports that programs listen on (dev servers and the like) on a computer: this one, or with computer a paired one - with the program's name, which of them are forwarded to this computer now and at what address, and the ports the user typed by hand for the project. With terminal or project, the ports of that terminal's own programs are marked.",
      parameters: obj(WHERE),
      async run(args) {
        const x = await target(args);
        let ports, saved = [];
        if (x.term) {
          const r = await app.ports.list(x.term.id);
          if (r?.error === "offline") throw new Error(t("term.ports.offline", { name: nameOf(x.node) }));
          if (r?.error === "update") throw new Error(t("term.ports.needsUpdate", { name: nameOf(x.node) }));
          if (r?.error) throw new Error(r.message || t("term.ports.failed"));
          ports = rows(r?.ports);
          saved = x.exact && Array.isArray(r?.saved) ? r.saved : [];
        } else if (x.node) ports = rows(await deps.links.call(x.node, "ports.list", {}));
        else if (deps.served?.api) ports = rows(await deps.served.api("ports.list", {}));
        else throw new Error("No terminal of AgentDeck is open on this computer, and the ports go by a terminal: open_terminal opens one.");
        const forwards = (app.ports.forwards() || []).filter(f => f.node === x.node);
        return {
          computer: nameOf(x.node), terminal: x.exact ? x.term.id : undefined, project: x.project,
          listening: ports.slice(0, LISTED_MAX).map(p => ({ port: p.port, program: p.process || undefined, ofThisTerminal: x.exact && p.own ? true : undefined,
            address: x.node ? (local(x.node, forwards, p.port) ? addressOf(local(x.node, forwards, p.port)) : undefined) : addressOf(p.port) })),
          more: ports.length > LISTED_MAX ? ports.length - LISTED_MAX : undefined,
          forwarded: x.node ? forwards.map(f => ({ port: f.port, address: addressOf(f.localPort) })) : undefined,
          remembered: saved.length ? saved : undefined,
          note: x.node ? "A port without an address is not forwarded yet: forward_port or open_port forwards it." : "This computer's ports open as they are; nothing is forwarded."
        };
      } },
    { name: "list_forwarded_ports", area: "ports", risk: "read", returnsUntrusted: "names", source: "computer",
      description: "Every port of another computer that is forwarded to this one now, with the address it has here.",
      parameters: obj({}),
      async run() {
        return (app.ports.forwards() || []).map(f => ({ computer: nameOf(f.node), port: f.port, address: addressOf(f.localPort) }));
      } },
    { name: "forward_port", area: "ports", risk: "act", returnsUntrusted: false,
      description: "Forwards a port of a paired computer to this one and answers with the address here (http://localhost:<port>), without opening anything. Only that computer's own localhost is reached, and only a port something listens on there. A port of this computer needs no forwarding: its address is answered as it is.",
      parameters: obj({ port: PORT, ...WHERE, https: { type: "boolean", description: "The address as https://" } }, ["port"]),
      async run({ port, https, ...where }) {
        const x = await withTerminal(where);
        const address = await app.ports.address(x.term.id, port, https === true);
        return { address, port, computer: nameOf(x.node), forwarded: Boolean(x.node) };
      } },
    { name: "open_port", area: "ports", risk: "act", returnsUntrusted: false,
      description: "Opens a port of a computer in the browser on this computer - forwarded first when it is a paired computer's. Use it for \"open the dev server\", \"show me port 3000 of Studio\".",
      parameters: obj({ port: PORT, ...WHERE, https: { type: "boolean", description: "Open as https://" },
        remember: { type: "boolean", description: "Keep the port in the project's list of ports (as \"Other port…\" does)" } }, ["port"]),
      async run({ port, https, remember, ...where }) {
        const x = await withTerminal(where);
        const address = await app.ports.open(x.term.id, port, { https: https === true, remember: remember === true && x.exact });
        return { opened: address, port, computer: nameOf(x.node), forwarded: Boolean(x.node), remembered: remember === true && x.exact ? true : undefined };
      } },
    { name: "copy_port_address", area: "ports", risk: "act", returnsUntrusted: false,
      description: "Puts the address of a computer's port on this computer's clipboard (forwarded first when it is a paired computer's).",
      parameters: obj({ port: PORT, ...WHERE }, ["port"]),
      async run({ port, ...where }) {
        const x = await withTerminal(where);
        const address = await app.ports.copy(x.term.id, port);
        return { copied: address, port, computer: nameOf(x.node) };
      } },
    { name: "stop_forwarding_port", area: "ports", risk: "act", returnsUntrusted: false,
      description: "Stops forwarding a port of a paired computer: its address on this computer stops answering, and open connections through it end. The program there runs on; the port can be forwarded again.",
      parameters: obj({ port: PORT, ...WHERE }, ["port"]),
      async run({ port, ...where }) {
        const x = await withTerminal(where);
        if (!x.node) throw new Error("A port of this computer is not forwarded, so there is nothing to stop.");
        if (!(app.ports.forwards() || []).some(f => f.node === x.node && f.port === port)) throw new Error(`Port ${port} of ${nameOf(x.node)} is not forwarded now (list_forwarded_ports).`);
        await app.ports.close(x.term.id, port);
        return { stopped: true, port, computer: nameOf(x.node) };
      } },
    { name: "forget_port", area: "ports", risk: "act", returnsUntrusted: false,
      description: "Takes a port the user typed by hand off a project's list of ports (\"Forget\" in the Ports menu). A forward of it stays until it is stopped. Needs the project or one of its terminals.",
      parameters: obj({ port: PORT, ...WHERE }, ["port"]),
      async run({ port, ...where }) {
        const x = await withTerminal(where);
        if (!x.exact) throw new Error("The list of ports belongs to a project: name the project (one with a terminal open) or a terminal of it.");
        await app.ports.forget(x.term.id, port);
        return { forgotten: port, project: x.project, computer: nameOf(x.node) };
      } }
  ];
};
