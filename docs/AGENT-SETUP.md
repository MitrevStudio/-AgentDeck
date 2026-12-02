# Настройка на агентите

Състояние (2026-12-01): **написано – хостът, мрежата (Mesh) и панелът.** Проверено с автоматични тестове на
временни папки (`test:agent-setup`) и с четене на истинските папки на една машина (Windows). **Срещу друг компютър
през мрежата, срещу headless хост и срещу истински инсталации на Codex и OpenCode с проектни настройки не е
пробвано.**

## 1. Какво получава потребителят

Бутон в горната лента (до „Срещи“) отваря панел вдясно от терминалите. Панелът показва за проекта, който се вижда
сега (проектът на фокусирания терминал, иначе показаното пространство), какво ще зареди всеки агент – Claude Code,
Codex, OpenCode – в две групи: **Проект** и **Глобални**. Във всяка група: умения, команди (custom prompts),
подагенти, куки (hooks), MCP сървъри, плъгини, и файлове, които не са се прочели.

- Само за преглед: панелът не пише нищо в настройките на агентите и не отваря файлове.
- Име, което е и в проекта, и глобално, се показва веднъж – там, където печели – с белег „с предимство“; другото
  място е в подсказката.
- Тайни не излизат: на MCP сървър се показват само имената на `env` и `headers`; аргументи, адрес и команда (и
  командата на кука) – със `REDACTED` на мястото на всичко, което прилича на ключ.
- Чете се при отваряне на панела, при смяна на показания проект и с бутона „Прочети отново“. Без опресняване на
  заден план. Отворен/затворен и ширината се помнят (localStorage), както ширината на страничната лента.
- Проект на друг компютър се чете на онзи компютър (`agentSetup.get`); по-стар AgentDeck там – съобщение да се обнови.

Извън обхвата: CLAUDE.md / AGENTS.md, промяна, включване/изключване, отваряне на файлове.

## 2. Пътищата (проверени 2026-12-01)

Източници: code.claude.com/docs/en/{skills, sub-agents, plugins-reference, hooks, settings, managed-settings, mcp,
claude-directory} (страниците споменават CLI до v2.1.331); learn.chatgpt.com/docs/{config-file, build-skills,
custom-prompts, hooks, agent-configuration/subagents} (developers.openai.com/codex пренасочва там); opencode.ai/docs
{config, skills, agents, commands, mcp-servers, plugins, migrate-v1} – документацията е за OpenCode 2; v1:
opencode.ai/v1/docs. Никоя страница няма дата.

### Claude Code

| Какво | Глобално | Проект | Кой печели |
|---|---|---|---|
| Умения | `~/.claude/skills/<име>/SKILL.md`; managed: `<managed>/.claude/skills` | `.claude/skills` в папката и във всяка над нея до корена на хранилището | managed > потребител > проект; умение > команда със същото име |
| Команди | `~/.claude/commands/**.md` (подпапка = `папка:име`) | `.claude/commands`, както уменията | като уменията (за командите отделно не е писано) |
| Подагенти | `~/.claude/agents/*.md` | `.claude/agents`, от папката нагоре до корена на хранилището; най-близкият печели | managed > проект > потребител > плъгин |
| Плъгини | `~/.claude/plugins/installed_plugins.json` (или `CLAUDE_CODE_PLUGIN_CACHE_DIR`), включени с `enabledPlugins` в настройките | инсталация със scope project/local за този път | имената им са `плъгин:име` и не се сблъскват |
| Куки | `~/.claude/settings.json` `hooks` | `.claude/settings.json`, `.claude/settings.local.json` | всички се изпълняват; `disableAllHooks` ги спира |
| MCP | `~/.claude.json` `mcpServers` (user); `projects["<път>"].mcpServers` (local) | `.mcp.json` (project) | local > project > user; `managed-mcp.json` поема всичко |
| Managed | Windows `C:\Program Files\ClaudeCode\`, macOS `/Library/Application Support/ClaudeCode/`, Linux `/etc/claude-code/`: `managed-settings.json`, `managed-settings.d/*.json`, `managed-mcp.json` | – | най-горе |

`CLAUDE_CONFIG_DIR` мести и `~/.claude`, и `.claude.json` (в самата папка). Регистърът (HKLM `Policies\ClaudeCode`)
не се чете.

### Codex

| Какво | Глобално | Проект | Кой печели |
|---|---|---|---|
| Конфигурация, MCP | `$CODEX_HOME/config.toml` (`~/.codex`), `[mcp_servers.<име>]`; системно `/etc/codex/config.toml` | `.codex/config.toml` от корена на хранилището до папката – **само за доверен проект** | най-близкият проект > потребител > система |
| Умения | `~/.agents/skills`; `$CODEX_HOME/skills` (по-старото място, още се чете); `/etc/codex/skills` | `.agents/skills` от папката до корена на хранилището | Codex показва еднаквите имена едно до друго – тук също |
| Custom prompts | `$CODEX_HOME/prompts/*.md` → `/prompts:име` (остаряло, заменено от уменията) | няма | – |
| Подагенти | `$CODEX_HOME/agents/*.toml` (`name`, `description`) | `.codex/agents/*.toml` | не е писано; тук проектът печели |
| Куки | `$CODEX_HOME/hooks.json` или `[hooks]` в config.toml; `/etc/codex/hooks.json`, Windows `%ProgramData%\OpenAI\Codex\hooks.json`; `notify` | `.codex/hooks.json` / `[hooks]` (само доверен проект; `notify` – не) | всички се изпълняват |

Доверието се гледа в `[projects."<път>"] trust_level = "trusted"` (папката или коренът на хранилището); иначе
проектните неща се показват с „недоверен“.

### OpenCode

| Какво | Глобално | Проект | Кой печели |
|---|---|---|---|
| Конфигурация | `~/.config/opencode/opencode.json(c)` (`XDG_CONFIG_HOME`), `OPENCODE_CONFIG`; managed: Windows `%ProgramData%\opencode`, macOS `/Library/Application Support/opencode`, Linux `/etc/opencode` | `opencode.json(c)` и `.opencode/opencode.json(c)` от папката нагоре; `OPENCODE_CONFIG_DIR` | managed > `.opencode` (най-близкият) > пряк `opencode.json` (най-близкият) > глобален |
| Ключове | v2: `agents`, `commands`, `plugins`, `mcp.servers.<име>`; v1 (още се приема): `agent`, `command`, `plugin`, `mode`, `mcp.<име>` | | |
| Папки | `~/.config/opencode/{agents,commands,skills,plugins}` | `.opencode/{…}`; единственото число (`agent/`, `command/`, `skill/`, `plugin/`, `mode/`) също се чете | проект > глобално, по-близкият > по-далечния |
| Умения от други агенти | `~/.claude/skills`, `~/.agents/skills` | `.claude/skills`, `.agents/skills` на всяко ниво | както горе |
| Куки | няма отделни – само плъгини (показват се като плъгини) | | |

OpenCode 2 търси до корена на диска; тук търсенето спира под домашната папка, когато проектът е в нея (над нея няма
чужди проекти, а `~/.claude`/`~/.agents` са на потребителя). `OPENCODE_CONFIG`/`OPENCODE_CONFIG_DIR` са описани само
в документацията на v1.

## 3. Как работи

- `src/host/agent-setup.js` – `readAgentSetup(dir, { home, env, platform })` → `{ dir, at, agents: [{ agent, project,
  global }] }`; всеки елемент: `kind` (skill, command, agent, hook, mcp, plugin, error), `name`, `description`,
  `level` (project, local, user, managed, admin, `plugin:<име>`), `file`, при нужда `overrides`, `disabled`,
  `untrusted`, `deprecated`, `envKeys`, `headerKeys`, `transport`.
- `src/host/config-text.js` – малки четци: JSONC, частта от TOML, която ползва Codex, front matter. Нови пакети няма.
- Граници (EDR/DLP): само известните папки, без обхождане на дървета; папка с умения – едно ниво, команди – две; до
  300 записа на папка; файл до 1 MB, Markdown – само първите 16 KB; нагоре – до 40 папки.
- Липсващ файл – нищо; счупен – елемент `error` в групата му; никога изключение.
- Мрежата: методът `agentSetup.get { dir }` в `src/mesh/serve.js` (същият за прозореца и за headless хоста),
  `host.info.agentSetup = 1`. В main: `agentSetup:get (node, dir)` → `{ value }` или `{ error, message }`
  (`offline`, `update` за по-стар хост, или код на хоста). Папката минава през `resolveFolder` (цял път, съществува).
- Панелът: `src/agent-setup-ui.js`, стилове в `styles.css`, текстове `agentSetup.*` в `i18n.js` (en, bg).

## 4. Непроверено

- Друг компютър през мрежата и headless хост с истински връзки (само `served.api` в теста).
- Истински проектни настройки на Codex (доверен проект, `.codex/agents`, `[hooks]`) и OpenCode 2 – само по
  документацията и временни папки.
- macOS и Linux пътищата за managed – само по документацията.
