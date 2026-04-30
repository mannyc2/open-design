#!/usr/bin/env bun
import { parseArgs } from "util";
import { createInterface } from "node:readline/promises";
import { randomUUID } from "node:crypto";
import { stat, readFile, writeFile, readlink, symlink, unlink, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startServer } from "./server.js";
import { listSkills } from "./skills.js";
import { listDesignSystems, readDesignSystem } from "./design-systems.js";
import { composeProjectPrompt } from "./prompt.js";
import { getProject, getTemplate, insertProject, listProjects, openDatabase, updateProject } from "./db.js";
import { ensureProject, listFiles, projectDir } from "./projects.js";

declare module "bun" {
  interface Env {
    OD_PORT?: string;
    OD_DATA_DIR?: string;
  }
}

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const RUNTIME_DATA_DIR = Bun.env.OD_DATA_DIR
  ? path.resolve(Bun.env.OD_DATA_DIR)
  : path.join(PROJECT_ROOT, ".od");
const PROJECTS_DIR = path.join(RUNTIME_DATA_DIR, "projects");
const SKILLS_DIR = path.join(PROJECT_ROOT, "skills");
const DESIGN_SYSTEMS_DIR = path.join(PROJECT_ROOT, "design-systems");
const DEFAULT_PORT = 7456;
const PROJECT_KINDS = ["prototype", "deck", "template", "design-system"] as const;
const SLUG_RE = /[^a-z0-9]+/g;
const TRIM_DASH_RE = /^-+|-+$/g;

type ProjectKind = (typeof PROJECT_KINDS)[number];
type CommandHandler = (args: string[]) => Promise<void>;

// ---------------------------------------------------------------------------
// Harness registry
// ---------------------------------------------------------------------------

interface Harness {
  name: string;
  /** Build the spawn argv. cwd is set separately. */
  argv: (prompt: string) => string[];
}

const HARNESSES: Record<string, Harness> = {
  claude: {
    name: "Claude Code",
    argv: (prompt) => [
      "claude",
      prompt,
      "--add-dir",
      SKILLS_DIR,
      "--add-dir",
      DESIGN_SYSTEMS_DIR,
    ],
  },
  codex: {
    name: "Codex CLI",
    argv: (prompt) => [
      "codex",
      "--add-dir",
      SKILLS_DIR,
      "--add-dir",
      DESIGN_SYSTEMS_DIR,
      prompt,
    ],
  },
};

const HARNESS_IDS = Object.keys(HARNESSES);

// ---------------------------------------------------------------------------
// User defaults (~/.config/open-design/defaults.json)
// ---------------------------------------------------------------------------

const CONFIG_DIR = path.join(
  Bun.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
  "open-design",
);

interface UserDefaults {
  harness?: string;
  skill?: string;
  designSystem?: string;
}

async function loadDefaults(): Promise<UserDefaults> {
  try {
    const raw = await readFile(path.join(CONFIG_DIR, "defaults.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const commands = {
  serve,
  start,
  resume,
  new: createProject,
  prompt: printPrompt,
  preview,
  list,
  skills,
  designs,
  files,
  "shell-init": shellInit,
} satisfies Record<string, CommandHandler>;

type Command = keyof typeof commands;

// ---------------------------------------------------------------------------
// Interactive helpers (readline-based, no third-party deps)
// ---------------------------------------------------------------------------

function createRl() {
  return createInterface({ input: process.stdin, output: process.stderr });
}

async function ask(rl: ReturnType<typeof createRl>, question: string): Promise<string> {
  const answer = await rl.question(`${question} `);
  return answer.trim();
}

async function pick<T>(
  rl: ReturnType<typeof createRl>,
  label: string,
  items: T[],
  display: (item: T) => string,
): Promise<T> {
  console.error(label);
  const labels = items.map((item, i) => {
    const text = display(item);
    console.error(`  ${i + 1}) ${text}`);
    return text;
  });
  const raw = await ask(rl, "Choice:");
  // Try as a number first.
  const num = parseInt(raw, 10);
  if (Number.isFinite(num) && num >= 1 && num <= items.length) {
    return items[num - 1]!;
  }
  // Fall back to text match (case-insensitive, matches if the label starts with the input).
  const lower = raw.toLowerCase();
  const textMatch = items.findIndex((_item, i) =>
    labels[i]!.toLowerCase().startsWith(lower),
  );
  if (textMatch >= 0) return items[textMatch]!;
  fail(`invalid choice: "${raw}"`);
}

// ---------------------------------------------------------------------------
// Daemon auto-start
// ---------------------------------------------------------------------------

async function ensureDaemon(): Promise<void> {
  const port = parsePort(Bun.env.OD_PORT);
  const url = `http://127.0.0.1:${port}/api/health`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (res.ok) return; // already running
  } catch {
    // not running — start in background
  }
  console.error("[od] starting daemon in background…");
  const proc = Bun.spawn(["bun", path.join(import.meta.dir, "cli.ts"), "serve", "--no-open"], {
    stdio: ["ignore", "ignore", "ignore"],
    cwd: PROJECT_ROOT,
  });
  proc.unref();
  // Give it a moment to bind.
  for (let i = 0; i < 20; i++) {
    await Bun.sleep(250);
    try {
      const check = await fetch(url, { signal: AbortSignal.timeout(800) });
      if (check.ok) return;
    } catch { /* retry */ }
  }
  console.error("[od] warning: daemon may not have started — continuing anyway");
}

// ---------------------------------------------------------------------------
// Current project (.od/current → project id)
// ---------------------------------------------------------------------------

const CURRENT_FILE = path.join(RUNTIME_DATA_DIR, "current");

async function setCurrent(id: string) {
  await mkdir(RUNTIME_DATA_DIR, { recursive: true });
  await writeFile(CURRENT_FILE, id, "utf8");
}

async function getCurrent(): Promise<string | null> {
  try {
    const id = (await readFile(CURRENT_FILE, "utf8")).trim();
    return id || null;
  } catch {
    return null;
  }
}

async function requireProjectId(positionals: string[]): Promise<string> {
  const explicit = positionals[0];
  if (explicit) return explicit;
  const current = await getCurrent();
  if (current) return current;
  fail("no project id given and no current project set (run `bun run ods start` first)");
}

// ---------------------------------------------------------------------------
// Harness prompt composer
// ---------------------------------------------------------------------------

async function composeHarnessPrompt(id: string): Promise<string> {
  const db = openDatabase(PROJECT_ROOT, { dataDir: RUNTIME_DATA_DIR });
  const project = getProject(db, id);
  const files = project ? await listProjectFilesIfPresent(id) : [];
  const template =
    project?.metadata?.kind === "template" && project.metadata.templateId
      ? getTemplate(db, project.metadata.templateId)
      : undefined;
  const prompt = await composeProjectPrompt({
    project,
    projectFiles: files,
    skillsRoot: SKILLS_DIR,
    designSystemsRoot: DESIGN_SYSTEMS_DIR,
    projectsRoot: PROJECTS_DIR,
    template,
    listSkills,
    listDesignSystems,
    readDesignSystem,
    projectDir,
  });
  return `${prompt.trim()}\n\n---\n\n# User request\n\nUse the instructions above as context for this project. Briefly acknowledge the project setup, then wait for my next instruction.`;
}

// ---------------------------------------------------------------------------
// Fuzzy project match
// ---------------------------------------------------------------------------

function findProject(db: ReturnType<typeof openDatabase>, query: string) {
  const projects = listProjects(db);
  if (!projects.length) fail("no projects found");
  // Exact id match first.
  const exact = projects.find((p: any) => p.id === query);
  if (exact) return exact;
  // Substring match on name or id (case-insensitive).
  const lower = query.toLowerCase();
  const matches = projects.filter(
    (p: any) =>
      p.id.toLowerCase().includes(lower) ||
      (p.name && p.name.toLowerCase().includes(lower)),
  );
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    console.error("Multiple matches:");
    matches.forEach((p: any) => console.error(`  ${p.id}\t${p.name}`));
    fail("ambiguous query — be more specific");
  }
  fail(`no project matching "${query}"`);
}

const [, , rawCommand, ...commandArgs] = Bun.argv;

try {
  if (!rawCommand || rawCommand === "-h" || rawCommand === "--help" || rawCommand === "help") {
    printHelp();
  } else if (isCommand(rawCommand)) {
    await commands[rawCommand](commandArgs);
  } else {
    fail(`unknown command: ${rawCommand}`);
  }
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

async function serve(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: "string", short: "p" },
      "no-open": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  const port = parsePort(values.port ?? Bun.env.OD_PORT);

  const started = await startServer({ port });
  const url = typeof started === "string" ? started : started.url;
  printListenUrls(url);
  if (!values["no-open"]) openUrl(url);
}

// ---------------------------------------------------------------------------
// start — interactive project creation + harness launch
// ---------------------------------------------------------------------------

async function start(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      skill: { type: "string" },
      "design-system": { type: "string" },
      kind: { type: "string" },
      harness: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });

  const rl = createRl();
  try {
    // Name
    const name = values.name?.trim() || await ask(rl, "Project name:");
    assert(name, "name is required");

    const defaults = await loadDefaults();

    // Skill
    const allSkills = await listSkills(SKILLS_DIR);
    let skillId = values.skill?.trim();
    if (!skillId && defaults.skill && allSkills.some((s) => s.id === defaults.skill)) {
      skillId = defaults.skill;
    }
    if (!skillId && allSkills.length) {
      const chosen = await pick(rl, "Skill:", allSkills, (s) => `${s.id} — ${s.description || s.name}`);
      skillId = chosen.id;
    }

    // Design system
    const allDS = await listDesignSystems(DESIGN_SYSTEMS_DIR);
    let dsId = values["design-system"]?.trim();
    if (!dsId && defaults.designSystem && allDS.some((d) => d.id === defaults.designSystem)) {
      dsId = defaults.designSystem;
    }
    if (!dsId && allDS.length) {
      const chosen = await pick(rl, "Design system:", allDS, (d) => `${d.id} — ${d.title}`);
      dsId = chosen.id;
    }

    // Harness
    let harnessId = values.harness?.trim() || defaults.harness;
    if (!harnessId) {
      const entries = HARNESS_IDS.map((id) => ({ id, ...HARNESSES[id] }));
      const chosen = await pick(rl, "Harness:", entries, (h) => `${h.id} — ${h.name}`);
      harnessId = chosen.id;
    }
    const harness = HARNESSES[harnessId];
    if (!harness) fail(`unknown harness: ${harnessId} (available: ${HARNESS_IDS.join(", ")})`);

    rl.close();

    // Ensure daemon running
    await ensureDaemon();

    // Create project
    const kind = normalizeKind(values.kind);
    const db = openDatabase(PROJECT_ROOT, { dataDir: RUNTIME_DATA_DIR });
    const now = Date.now();
    const id = await uniqueProjectId(name);
    const project = insertProject(db, {
      id,
      name,
      skillId: skillId || null,
      designSystemId: dsId || null,
      pendingPrompt: null,
      metadata: { kind, harness: harnessId },
      createdAt: now,
      updatedAt: now,
    });
    if (!project) fail("failed to create project");
    await ensureProject(PROJECTS_DIR, id);

    // Compose first-turn prompt + set current
    const prompt = await composeHarnessPrompt(id);
    await setCurrent(id);

    const cwd = projectDir(PROJECTS_DIR, id);
    const port = parsePort(Bun.env.OD_PORT);
    console.error(`[od] project: ${id}`);
    console.error(`[od] cwd:     ${cwd}`);
    console.error(`[od] preview: http://127.0.0.1:${port}/api/projects/${encodeURIComponent(id)}/raw/index.html`);
    console.error(`[od] harness: ${harness.name}`);
    console.error("");

    // Spawn harness — takes over the terminal
    const proc = Bun.spawn(harness.argv(prompt), {
      cwd,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    const exitCode = await proc.exited;
    process.exit(exitCode);
  } finally {
    rl.close();
  }
}

// ---------------------------------------------------------------------------
// resume — pick an existing project and launch harness
// ---------------------------------------------------------------------------

async function resume(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      harness: { type: "string" },
    },
    strict: true,
    allowPositionals: true,
  });

  const db = openDatabase(PROJECT_ROOT, { dataDir: RUNTIME_DATA_DIR });
  let project: any;

  if (positionals.length) {
    // Fuzzy find by query
    project = findProject(db, positionals.join(" "));
  } else {
    const projects = listProjects(db);
    if (!projects.length) fail("no projects to resume");
    if (projects.length === 1) {
      project = projects[0];
    } else {
      const rl = createRl();
      try {
        project = await pick(rl, "Project:", projects, (p: any) => `${p.name} (${p.id})`);
      } finally {
        rl.close();
      }
    }
  }

  console.error(`[od] resuming: ${project.name} (${project.id})`);

  // Resolve harness — use stored preference, flag override, config default, or ask
  const defaults = await loadDefaults();
  let harnessId = values.harness?.trim() || project.metadata?.harness || defaults.harness;
  if (!harnessId) {
    const rl = createRl();
    try {
      const entries = HARNESS_IDS.map((id) => ({ id, ...HARNESSES[id] }));
      const chosen = await pick(rl, "Harness:", entries, (h) => `${h.id} — ${h.name}`);
      harnessId = chosen.id;
    } finally {
      rl.close();
    }
    // Persist for next resume
    updateProject(db, project.id, {
      metadata: { ...project.metadata, harness: harnessId },
    });
  }
  const harness = HARNESSES[harnessId];
  if (!harness) fail(`unknown harness: ${harnessId} (available: ${HARNESS_IDS.join(", ")})`);

  // Ensure daemon running
  await ensureDaemon();

  // Refresh composed prompt + set current
  await ensureProject(PROJECTS_DIR, project.id);
  const prompt = await composeHarnessPrompt(project.id);
  await setCurrent(project.id);

  const cwd = projectDir(PROJECTS_DIR, project.id);
  const port = parsePort(Bun.env.OD_PORT);
  console.error(`[od] cwd:     ${cwd}`);
  console.error(`[od] preview: http://127.0.0.1:${port}/api/projects/${encodeURIComponent(project.id)}/raw/index.html`);
  console.error(`[od] harness: ${harness.name}`);
  console.error("");

  // Spawn harness
  const proc = Bun.spawn(harness.argv(prompt), {
    cwd,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;
  process.exit(exitCode);
}

// ---------------------------------------------------------------------------
// new — create project without launching
// ---------------------------------------------------------------------------

async function createProject(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      skill: { type: "string" },
      "design-system": { type: "string" },
      kind: { type: "string" },
      json: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });

  const name = values.name?.trim();
  assert(name, "--name is required");
  const skillId = values.skill?.trim();
  const designSystemId = values["design-system"]?.trim();
  const kind = normalizeKind(values.kind);

  if (skillId) await assertSkill(skillId);
  if (designSystemId) await assertDesignSystem(designSystemId);

  const db = openDatabase(PROJECT_ROOT, { dataDir: RUNTIME_DATA_DIR });
  const now = Date.now();
  const id = await uniqueProjectId(name);
  const project = insertProject(db, {
    id,
    name,
    skillId: skillId || null,
    designSystemId: designSystemId || null,
    pendingPrompt: null,
    metadata: { kind },
    createdAt: now,
    updatedAt: now,
  });
  if (!project) fail("failed to create project");
  await ensureProject(PROJECTS_DIR, id);

  const output = {
    project,
    cwd: projectDir(PROJECTS_DIR, id),
    promptCommand: `bun run od prompt ${id}`,
    previewUrl: previewUrl(id),
  };

  if (values.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(`Project: ${project.id}`);
    console.log(`Name: ${project.name}`);
    console.log(`CWD: ${output.cwd}`);
    console.log(`Prompt: ${output.promptCommand}`);
    console.log(`Preview: ${output.previewUrl}`);
  }
}

async function printPrompt(args: string[]) {
  const { positionals } = parseArgs({
    args,
    options: {},
    strict: true,
    allowPositionals: true,
  });
  const id = await requireProjectId(positionals);
  const db = openDatabase(PROJECT_ROOT, { dataDir: RUNTIME_DATA_DIR });
  const project = getProject(db, id);
  const files = project ? await listProjectFilesIfPresent(id) : [];
  const template =
    project?.metadata?.kind === "template" && project.metadata.templateId
      ? getTemplate(db, project.metadata.templateId)
      : undefined;
  const prompt = await composeProjectPrompt({
    project,
    projectFiles: files,
    skillsRoot: SKILLS_DIR,
    designSystemsRoot: DESIGN_SYSTEMS_DIR,
    projectsRoot: PROJECTS_DIR,
    template,
    listSkills,
    listDesignSystems,
    readDesignSystem,
    projectDir,
  });
  console.log(prompt);
}

async function preview(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      file: { type: "string" },
    },
    strict: true,
    allowPositionals: true,
  });
  const id = await requireProjectId(positionals);
  const file = values.file || (await defaultPreviewFile(id));
  const url = previewUrl(id, file);
  console.log(url);
  openUrl(url);
}

async function list(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  const db = openDatabase(PROJECT_ROOT, { dataDir: RUNTIME_DATA_DIR });
  const projects = listProjects(db);
  if (values.json) {
    console.log(JSON.stringify({ projects }, null, 2));
    return;
  }
  for (const project of projects) {
    console.log(`${project.id}\t${project.name}`);
  }
}

async function skills(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  const items = await listSkills(SKILLS_DIR);
  const skills = items.map(toPublicSkill);
  if (values.json) {
    console.log(JSON.stringify({ skills }, null, 2));
    return;
  }
  for (const skill of skills) {
    console.log(`${skill.id}\t${skill.mode}\t${skill.description}`);
  }
}

async function designs(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  const designSystems = (await listDesignSystems(DESIGN_SYSTEMS_DIR)).map(
    toPublicDesignSystem,
  );
  if (values.json) {
    console.log(JSON.stringify({ designSystems }, null, 2));
    return;
  }
  for (const system of designSystems) {
    console.log(`${system.id}\t${system.title}`);
  }
}

async function files(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
    },
    strict: true,
    allowPositionals: true,
  });
  const id = await requireProjectId(positionals);
  const projectFiles = await listProjectFilesIfPresent(id);
  if (values.json) {
    console.log(JSON.stringify({ files: projectFiles }, null, 2));
    return;
  }
  for (const file of projectFiles) {
    console.log(`${file.name}\t${file.kind}\t${file.size}`);
  }
}

// ---------------------------------------------------------------------------
// shell-init — emit shell function + completions
// ---------------------------------------------------------------------------

async function shellInit(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      name: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });

  const name = values.name || "ods";
  if (!/^[a-zA-Z_]\w*$/.test(name)) {
    fail("--name must be a valid shell identifier (letters, digits, underscores)");
  }

  const cliPath = path.join(import.meta.dir, "cli.ts");
  const cmds = Object.keys(commands).join(" ");

  console.log(`${name}() {
  command bun "${cliPath}" "$@"
}

if [ -n "$BASH_VERSION" ]; then
  _${name}_complete() {
    if [ "$COMP_CWORD" -eq 1 ]; then
      COMPREPLY=($(compgen -W "${cmds}" -- "\${COMP_WORDS[\$COMP_CWORD]}"))
    fi
  }
  complete -F _${name}_complete ${name}
fi

if [ -n "$ZSH_VERSION" ]; then
  compctl -k "(${cmds})" ${name}
fi`);
}

async function assertSkill(id: string) {
  const skills = await listSkills(SKILLS_DIR);
  if (!skills.some((skill) => skill.id === id)) {
    fail(`skill not found: ${id}`);
  }
}

async function assertDesignSystem(id: string) {
  if ((await readDesignSystem(DESIGN_SYSTEMS_DIR, id)) === null) {
    fail(`design system not found: ${id}`);
  }
}

async function defaultPreviewFile(id: string) {
  const files = await listProjectFilesIfPresent(id);
  let firstHtml: string | undefined;
  for (const file of files) {
    if (file.name === "index.html") return "index.html";
    if (firstHtml === undefined && file.name.endsWith(".html")) {
      firstHtml = file.name;
    }
  }
  return firstHtml ?? "index.html";
}

function previewUrl(id: string, file = "index.html") {
  return `http://127.0.0.1:${parsePort(Bun.env.OD_PORT)}/api/projects/${encodeURIComponent(id)}/raw/${encodePath(file)}`;
}

function encodePath(value: string) {
  return value
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

function isCommand(value: string): value is Command {
  return value in commands;
}

function isProjectKind(value: string): value is ProjectKind {
  const kinds: readonly string[] = PROJECT_KINDS;
  return kinds.includes(value);
}

function normalizeKind(value: string | undefined): ProjectKind {
  if (!value) return "prototype";
  if (isProjectKind(value)) return value;
  fail(`--kind must be one of: ${PROJECT_KINDS.join(", ")}`);
}

async function uniqueProjectId(name: string) {
  const slug = slugify(name);
  for (let i = 0; i < 3; i++) {
    const id = `${slug}-${randomUUID().slice(0, 8)}`;
    if (!(await pathExists(projectDir(PROJECTS_DIR, id)))) return id;
  }
  fail("could not allocate a unique project id");
}

function slugify(name: string) {
  return name
    .toLowerCase()
    .replace(SLUG_RE, "-")
    .replace(TRIM_DASH_RE, "")
    .slice(0, 48) || "project";
}

async function pathExists(value: string) {
  try {
    await stat(value);
    return true;
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") return false;
    throw err;
  }
}

async function listProjectFilesIfPresent(id: string) {
  try {
    return await listFiles(PROJECTS_DIR, id);
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") return [];
    throw err;
  }
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function parsePort(value: string | undefined) {
  const port = value ? Number(value) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port <= 0) {
    fail("port must be a positive integer");
  }
  return port;
}

function toPublicSkill(skill: Awaited<ReturnType<typeof listSkills>>[number]) {
  const { body, dir, ...rest } = skill;
  void body;
  void dir;
  return rest;
}

function toPublicDesignSystem(
  system: Awaited<ReturnType<typeof listDesignSystems>>[number],
) {
  const { body, ...rest } = system;
  void body;
  return rest;
}

function openUrl(url: string) {
  const command = process.platform === "darwin"
    ? ["open", url]
    : process.platform === "win32"
      ? ["cmd", "/c", "start", "", url]
      : ["xdg-open", url];
  Bun.spawn(command, { stdio: ["ignore", "ignore", "ignore"] }).unref();
}

function printListenUrls(localUrl: string) {
  console.log("[od] listening");
  console.log(`  Local:   ${localUrl}`);
  const port = new URL(localUrl).port;
  const networks = networkUrls(port);
  if (networks.length) {
    for (const url of networks) {
      console.log(`  Network: ${url}`);
    }
  } else {
    console.log("  Network: unavailable");
  }
}

function networkUrls(port: string) {
  const urls: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      urls.push(`http://${entry.address}:${port}`);
    }
  }
  return urls;
}

function printHelp() {
  console.log(`Usage:
  ods start      [--name <n>] [--skill <id>] [--design-system <id>] [--harness claude|codex]
  ods resume     [query] [--harness claude|codex]
  ods serve      [--port <n>] [--no-open]
  ods new        --name <name> [--skill <id>] [--design-system <id>] [--kind <kind>] [--json]
  ods prompt     [project-id]
  ods preview    [project-id] [--file <path>]
  ods list       [--json]
  ods skills     [--json]
  ods designs    [--json]
  ods files      [project-id] [--json]
  ods shell-init [--name <func>]

Shortcuts:
  ods start           Interactive new project → picks skill, design system, harness → launches agent
  ods resume           Resume most recent project in its harness
  ods resume <query>   Fuzzy-match project by name and resume

Shell setup (add to .bashrc / .zshrc):
  eval "$(ods shell-init)"            # creates 'ods' function with completions
  eval "$(ods shell-init --name dz)"  # custom function name

Defaults (~/.config/open-design/defaults.json):
  { "harness": "claude", "skill": "...", "designSystem": "..." }

From this repo: bun run ods <command>
Global bin: ods (or open-design)
When project-id is omitted, prompt/preview/files use the current project (set by start/resume).`);
}

function fail(message: string): never {
  console.error(`[od] ${message}`);
  process.exit(1);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}
