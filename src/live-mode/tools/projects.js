// Live Mode tools: the projects and their groups - this computer's and, with `computer`, a paired one's. The list is
// the registry (host/registry.js), which keeps the other computers' projects too; the edits are the app's own actions
// (live-mode/app-actions.js), the same functions the window's menus call. Nothing here removes a file: a project is
// an entry of the list.
const { obj } = require("./index");
const { nameLevel } = require("../spoken");

const COMPUTER = { type: "string", maxLength: 80, description: "The name of a paired computer; omit for this computer" };
const PROJECT = { type: "string", minLength: 1, maxLength: 1000, description: "A project's name (a part of it will do) or its path, from list_projects" };
const NAME = { type: "string", minLength: 1, maxLength: 80 };
const iso = ms => (ms ? new Date(ms).toISOString() : null);

module.exports = deps => {
  const { find, app } = deps;
  const nodeOf = computer => (computer === undefined ? "" : find.computer(computer, { online: false }));
  const groupName = (reg, id) => (reg.groups || []).find(g => g.id === id)?.name || null;
  // A group by its name (or a part of it) or its id.
  function group(reg, said) {
    const q = String(said).trim().toLowerCase(), list = reg.groups || [];
    for (const fits of [g => g.id === said, g => g.name.toLowerCase() === q, g => g.name.toLowerCase().includes(q)]) {
      const hits = list.filter(fits);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new Error(`Several groups match "${said}": ${hits.map(g => g.name).join(", ")}. Ask the user which one.`);
    }
    throw new Error(`No group matches "${said}". Groups: ${list.map(g => g.name).join(", ") || "none"}.`);
  }

  return [
    { name: "list_projects", area: "projects", risk: "read", returnsUntrusted: "names", source: "projects",
      description: "The user's projects: name, folder, group, how many sessions each has, when it was last active and how many sessions run in it now. This computer's by default; with `computer` those of a paired computer, with all: true those of every computer, with name those called like that on every computer.",
      parameters: obj({ computer: COMPUTER, all: { type: "boolean", description: "Every computer's projects" },
        name: { type: "string", minLength: 1, maxLength: 200, description: "Only the projects with this name or folder, as the user said it (a part of it will do)" } }),
      async run({ computer, all, name }) {
        const reg = await find.registry();
        const nodes = all || (name && computer === undefined) ? ["", ...find.computers().map(n => n.id)] : [nodeOf(computer)];
        const out = [];
        for (const node of nodes) {
          if (!node) {
            // This computer's rows are the command centre's (orchestrator.js listProjects).
            for (const row of await deps.centre.listProjects()) {
              const p = (reg.projects || []).find(x => !x.node && find.norm(x.path) === find.norm(row.path));
              out.push({ ...row, group: groupName(reg, p?.group), computer: null });
            }
            continue;
          }
          const online = deps.links.online(node);
          const [data, live] = online ? await Promise.all([find.dataOf(node), find.liveOf(node)]).catch(() => [null, null]) : [null, null];
          for (const p of (reg.projects || []).filter(x => x.node === node)) {
            const sessions = (data?.sessions || []).filter(s => find.inFolder(s.cwd, p.path, node));
            out.push({ name: p.name, path: p.path, sessions: sessions.length, lastActivity: iso(Math.max(0, ...sessions.map(s => s.updatedAt || 0))),
              running: (live || []).filter(l => !l.unlinked && find.inFolder(l.cwd, p.path, node)).length, group: groupName(reg, p.group), computer: find.nodeName(node), online });
          }
        }
        return name ? out.filter(p => nameLevel(name, [p.name, String(p.path).split(/[\\/]/).filter(Boolean).at(-1)])) : out;
      } },
    { name: "add_project", area: "projects", risk: "act", returnsUntrusted: false,
      description: "Adds an existing folder to the list of projects, by its whole path (on another computer: a path there, or one from ~). Creates nothing on the disk.",
      parameters: obj({ path: { type: "string", minLength: 1, maxLength: 4096, description: "The folder's whole path" }, computer: COMPUTER }, ["path"]),
      async run({ path: dir, computer }) {
        const node = computer === undefined ? "" : find.computer(computer);
        if (node) {
          const r = await app.remote.addProject(node, dir);
          return { added: r.added !== false, name: r.name, path: r.path, computer: find.nodeName(node) };
        }
        const before = (await find.registry()).projects || [];
        const reg = await app.projects.add(dir);
        const p = (reg.projects || []).find(x => !x.node && find.norm(x.path) === find.norm(dir));
        if (!p) throw new Error("The folder was not added.");
        return { added: !before.some(x => !x.node && find.norm(x.path) === find.norm(dir)), name: p.name, path: p.path };
      } },
    { name: "remove_project", area: "projects", risk: "act", returnsUntrusted: false,
      description: "Takes a project off the list. Its folder, files and sessions stay where they are; it can be added again.",
      parameters: obj({ project: PROJECT, computer: COMPUTER }, ["project"]),
      async run({ project, computer }) {
        const p = await find.project(project, nodeOf(computer));
        await app.projects.remove(p.key, true);
        return { removed: p.name, path: p.path };
      } },
    { name: "rename_project", area: "projects", risk: "act", returnsUntrusted: false,
      description: "Gives a project another name in the list (the folder keeps its name).",
      parameters: obj({ project: PROJECT, name: NAME, computer: COMPUTER }, ["project", "name"]),
      async run({ project, name, computer }) {
        const p = await find.project(project, nodeOf(computer));
        if (!name.trim()) throw new Error("name must not be empty.");
        await app.projects.rename(p.key, name);
        return { renamed: p.name, name: name.trim().slice(0, 80) };
      } },
    { name: "show_project", area: "projects", risk: "act", returnsUntrusted: false,
      description: "Shows the project in AgentDeck's window: its tabs, or its sessions when it has none open.",
      parameters: obj({ project: PROJECT, computer: COMPUTER }, ["project"]),
      async run({ project, computer }) {
        if (computer === undefined) return deps.centre.showProject({ project }); // orchestrator.js showProject
        const p = await find.project(project, nodeOf(computer));
        await app.projects.show(p.key);
        return { shown: p.name };
      } },
    { name: "open_project_folder", area: "projects", risk: "act", returnsUntrusted: false,
      description: "Opens a project's folder in the system's file manager. This computer's projects only.",
      parameters: obj({ project: PROJECT }, ["project"]),
      async run({ project }) {
        const p = await find.project(project, "");
        const err = await app.window.openFolder(p.path);
        if (err) throw new Error(String(err));
        return { opened: p.path };
      } },
    { name: "set_project_order", area: "projects", risk: "act", returnsUntrusted: false,
      description: "How the list of projects is ordered: by last activity, or in the user's own order.",
      parameters: obj({ order: { type: "string", enum: ["activity", "custom"] } }, ["order"]),
      async run({ order }) {
        await app.projects.setOrder(order);
        return { order };
      } },
    { name: "list_groups", area: "projects", risk: "read", returnsUntrusted: "names", source: "projects",
      description: "The groups of projects, each with the names of its projects.",
      parameters: obj({}),
      async run() {
        const reg = await find.registry();
        return (reg.groups || []).map(g => ({ id: g.id, name: g.name, projects: (reg.projects || []).filter(p => p.group === g.id).map(p => p.name) }));
      } },
    { name: "create_group", area: "projects", risk: "act", returnsUntrusted: false,
      description: "Makes a group of projects, optionally named and holding one project to begin with.",
      parameters: obj({ name: NAME, project: PROJECT, computer: COMPUTER }),
      async run({ name, project, computer }) {
        const p = project === undefined ? null : await find.project(project, nodeOf(computer));
        const known = new Set(((await find.registry()).groups || []).map(g => g.id));
        const reg = await app.groups.create(p ? p.key : undefined);
        const made = (reg.groups || []).find(g => !known.has(g.id));
        if (!made) throw new Error("The group was not made.");
        if (name?.trim()) await app.groups.rename(made.id, name);
        return { created: name?.trim().slice(0, 80) || made.name, id: made.id, holds: p ? p.name : null };
      } },
    { name: "rename_group", area: "projects", risk: "act", returnsUntrusted: false,
      description: "Gives a group of projects another name.",
      parameters: obj({ group: { ...NAME, description: "The group's name or id" }, name: NAME }, ["group", "name"]),
      async run({ group: said, name }) {
        const g = group(await find.registry(), said);
        if (!name.trim()) throw new Error("name must not be empty.");
        await app.groups.rename(g.id, name);
        return { renamed: g.name, name: name.trim().slice(0, 80) };
      } },
    { name: "delete_group", area: "projects", risk: "act", returnsUntrusted: false,
      description: "Removes a group of projects. Its projects stay in the list, outside any group.",
      parameters: obj({ group: { ...NAME, description: "The group's name or id" } }, ["group"]),
      async run({ group: said }) {
        const g = group(await find.registry(), said);
        await app.groups.remove(g.id);
        return { deleted: g.name };
      } },
    { name: "move_project_to_group", area: "projects", risk: "act", returnsUntrusted: false,
      description: "Puts a project into a group, or takes it out of its group (omit group).",
      parameters: obj({ project: PROJECT, group: { type: "string", maxLength: 80, description: "The group's name or id; omit to take the project out of its group" }, computer: COMPUTER }, ["project"]),
      async run({ project, group: said, computer }) {
        const p = await find.project(project, nodeOf(computer));
        const g = said ? group(await find.registry(), said) : null;
        await app.projects.setGroup(p.key, g ? g.id : "");
        return { project: p.name, group: g ? g.name : null };
      } }
  ];
};
