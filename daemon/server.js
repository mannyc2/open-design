import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { listSkills } from './skills.js';
import { listDesignSystems, readDesignSystem } from './design-systems.js';
import { renderDesignSystemPreview } from './design-system-preview.js';
import { renderDesignSystemShowcase } from './design-system-showcase.js';
import { importClaudeDesignZip } from './claude-design-import.js';
import { buildDocumentPreview } from './document-preview.js';
import { composeProjectPrompt } from './prompt.js';
import {
  deleteProjectFile,
  ensureProject,
  listFiles,
  projectDir,
  readProjectFile,
  removeProjectDir,
  sanitizeName,
  writeProjectFile,
} from './projects.js';
import { validateArtifactManifestInput } from './artifact-manifest.js';
import {
  deleteConversation,
  deleteProject as dbDeleteProject,
  deleteTemplate,
  getConversation,
  getProject,
  getTemplate,
  insertConversation,
  insertProject,
  insertTemplate,
  listConversations,
  listMessages,
  listProjects,
  listTabs,
  listTemplates,
  openDatabase,
  setTabs,
  updateConversation,
  updateProject,
  upsertMessage,
} from './db.js';

const PROJECT_ROOT = path.resolve(import.meta.dir, '..');
const SKILLS_DIR = path.join(PROJECT_ROOT, 'skills');
const DESIGN_SYSTEMS_DIR = path.join(PROJECT_ROOT, 'design-systems');
const RUNTIME_DATA_DIR = Bun.env.OD_DATA_DIR
  ? path.resolve(Bun.env.OD_DATA_DIR)
  : path.join(PROJECT_ROOT, '.od');
const ARTIFACTS_DIR = path.join(RUNTIME_DATA_DIR, 'artifacts');
const PROJECTS_DIR = path.join(RUNTIME_DATA_DIR, 'projects');

const UPLOAD_DIR = path.join(os.tmpdir(), 'od-uploads');
const FRAMES_DIR = path.join(PROJECT_ROOT, 'assets', 'frames');

const JSON_LIMIT = 4 * 1024 * 1024;
const FILE_LIMIT = 20 * 1024 * 1024;
const IMPORT_LIMIT = 100 * 1024 * 1024;
const API_UPLOAD_MAX_FILES = 8;
const PROJECT_UPLOAD_MAX_FILES = 12;

fs.mkdirSync(PROJECTS_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

class HttpError extends Error {
  constructor(status, message, { code, payload } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

function renderDaemonHome(port) {
  const links = [
    ['/api/health', 'Health'],
    ['/api/projects', 'Projects JSON'],
    ['/api/skills', 'Skills JSON'],
    ['/api/design-systems', 'Design systems JSON'],
  ];
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>open-design-cli daemon</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
    main { width: min(720px, calc(100vw - 40px)); }
    h1 { margin: 0 0 8px; font-size: 28px; letter-spacing: 0; }
    p { margin: 0 0 20px; color: color-mix(in srgb, CanvasText 72%, transparent); line-height: 1.5; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.95em; }
    .links { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin: 24px 0; }
    a { border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 8px; padding: 12px 14px; color: inherit; text-decoration: none; }
    a:hover { border-color: color-mix(in srgb, CanvasText 44%, transparent); }
    .note { border-top: 1px solid color-mix(in srgb, CanvasText 14%, transparent); padding-top: 18px; font-size: 14px; }
  </style>
</head>
<body>
  <main>
    <h1>open-design-cli daemon</h1>
    <p>The daemon is running on port <code>${escapeHtml(port)}</code>. Use the CLI to create projects and open generated previews.</p>
    <div class="links">
      ${links.map(([href, label]) => `<a href="${href}">${label}</a>`).join('')}
    </div>
    <p class="note">Try <code>bun run od start</code>, then <code>bun run od preview</code>. Project previews are served from <code>/api/projects/&lt;id&gt;/raw/index.html</code>.</p>
  </main>
</body>
</html>`;
}

export async function startServer({ port = 7456, returnServer = false } = {}) {
  const db = openDatabase(PROJECT_ROOT, { dataDir: RUNTIME_DATA_DIR });

  const server = Bun.serve({
    port,
    hostname: '0.0.0.0',
    development: Bun.env.NODE_ENV !== 'production',
    routes: {
      '/': {
        GET: () => htmlResponse(renderDaemonHome(port)),
      },

      '/favicon.ico': {
        GET: () => new Response(null, { status: 204 }),
      },

      '/api/health': {
        GET: () => json({ ok: true, version: '0.1.0' }),
      },

      // ---- Projects (DB-backed) -------------------------------------------

      '/api/projects': {
        GET: () => {
          try {
            return json({ projects: listProjects(db) });
          } catch (err) {
            return json({ error: String(err) }, 500);
          }
        },
        POST: async (req) => {
          try {
            const { id, name, skillId, designSystemId, pendingPrompt, metadata } =
              await readJson(req);
            if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
              return json({ error: 'invalid project id' }, 400);
            }
            if (typeof name !== 'string' || !name.trim()) {
              return json({ error: 'name required' }, 400);
            }
            const now = Date.now();
            const cid = randomId();
            const createProject = db.transaction(() => {
              const created = insertProject(db, {
                id,
                name: name.trim(),
                skillId: skillId ?? null,
                designSystemId: designSystemId ?? null,
                pendingPrompt: pendingPrompt || null,
                metadata: metadata && typeof metadata === 'object' ? metadata : null,
                createdAt: now,
                updatedAt: now,
              });
              insertConversation(db, {
                id: cid,
                projectId: id,
                title: null,
                createdAt: now,
                updatedAt: now,
              });
              return created;
            });
            const project = createProject.immediate();

            // For "from template" projects, seed the chosen template's snapshot
            // HTML into the new project folder so the agent can Read/edit files
            // on disk (the system prompt also embeds them, but a real on-disk
            // copy lets the agent treat them as the project's working state).
            if (
              metadata &&
              typeof metadata === 'object' &&
              metadata.kind === 'template' &&
              typeof metadata.templateId === 'string'
            ) {
              const tpl = getTemplate(db, metadata.templateId);
              if (tpl && Array.isArray(tpl.files) && tpl.files.length > 0) {
                await ensureProject(PROJECTS_DIR, id);
                for (const f of tpl.files) {
                  if (!f || typeof f.name !== 'string' || typeof f.content !== 'string') {
                    continue;
                  }
                  try {
                    await writeProjectFile(
                      PROJECTS_DIR,
                      id,
                      f.name,
                      Buffer.from(f.content, 'utf8'),
                    );
                  } catch {
                    // Skip individual file failures — the template snapshot is
                    // best-effort; the agent still has the embedded copy.
                  }
                }
              }
            }
            return json({ project, conversationId: cid });
          } catch (err) {
            return handledError(err, 400);
          }
        },
      },

      '/api/import/claude-design': {
        POST: async (req) => {
          let tmpPath = null;
          try {
            assertMultipart(req);
            assertContentLength(req, IMPORT_LIMIT + 1024 * 1024);
            const form = await req.formData();
            const file = getFile(form, 'file');
            if (!file) return json({ error: 'zip file required' }, 400);
            assertFileSize(file, IMPORT_LIMIT);

            const originalName = file.name || 'Claude Design export.zip';
            if (!/\.zip$/i.test(originalName)) {
              return json({ error: 'expected a .zip file' }, 400);
            }

            tmpPath = path.join(UPLOAD_DIR, uploadTempName(originalName));
            await Bun.write(tmpPath, file);

            const id = randomId();
            const now = Date.now();
            const baseName = originalName.replace(/\.zip$/i, '').trim() || 'Claude Design import';
            const imported = await importClaudeDesignZip(tmpPath, projectDir(PROJECTS_DIR, id));
            fs.promises.unlink(tmpPath).catch(() => {});
            tmpPath = null;

            const cid = randomId();
            const importProject = db.transaction(() => {
              const created = insertProject(db, {
                id,
                name: baseName,
                skillId: null,
                designSystemId: null,
                pendingPrompt: `Imported from Claude Design ZIP: ${originalName}. Continue editing ${imported.entryFile}.`,
                metadata: {
                  kind: 'prototype',
                  importedFrom: 'claude-design',
                  entryFile: imported.entryFile,
                  sourceFileName: originalName,
                },
                createdAt: now,
                updatedAt: now,
              });
              insertConversation(db, {
                id: cid,
                projectId: id,
                title: 'Imported Claude Design project',
                createdAt: now,
                updatedAt: now,
              });
              setTabs(db, id, [imported.entryFile], imported.entryFile);
              return created;
            });
            const project = importProject.immediate();
            return json({
              project,
              conversationId: cid,
              entryFile: imported.entryFile,
              files: imported.files,
            });
          } catch (err) {
            if (tmpPath) fs.promises.unlink(tmpPath).catch(() => {});
            return handledError(err, 400);
          }
        },
      },

      '/api/projects/:id': {
        GET: (req) => {
          const project = getProject(db, req.params.id);
          if (!project) return json({ error: 'not found' }, 404);
          return json({ project });
        },
        PATCH: async (req) => {
          try {
            const patch = await readJson(req);
            const project = updateProject(db, req.params.id, patch);
            if (!project) return json({ error: 'not found' }, 404);
            return json({ project });
          } catch (err) {
            return handledError(err, 400);
          }
        },
        DELETE: async (req) => {
          try {
            dbDeleteProject(db, req.params.id);
            await removeProjectDir(PROJECTS_DIR, req.params.id).catch(() => {});
            return json({ ok: true });
          } catch (err) {
            return json({ error: String(err) }, 400);
          }
        },
      },

      '/api/projects/:id/prompt': {
        GET: async (req) => {
          try {
            const project = getProject(db, req.params.id);
            const files = project ? await listFiles(PROJECTS_DIR, req.params.id).catch(() => []) : [];
            const template =
              project?.metadata?.kind === 'template' && project.metadata.templateId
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
            return text(prompt, 200, 'text/plain; charset=utf-8');
          } catch (err) {
            const status = err?.statusCode || 500;
            return text(err?.message || String(err), status, 'text/plain; charset=utf-8');
          }
        },
      },

      // ---- Conversations ----------------------------------------------------

      '/api/projects/:id/conversations': {
        GET: (req) => {
          if (!getProject(db, req.params.id)) {
            return json({ error: 'project not found' }, 404);
          }
          return json({ conversations: listConversations(db, req.params.id) });
        },
        POST: async (req) => {
          if (!getProject(db, req.params.id)) {
            return json({ error: 'project not found' }, 404);
          }
          const { title } = await readJson(req).catch(() => ({}));
          const now = Date.now();
          const conv = insertConversation(db, {
            id: randomId(),
            projectId: req.params.id,
            title: typeof title === 'string' ? title.trim() || null : null,
            createdAt: now,
            updatedAt: now,
          });
          return json({ conversation: conv });
        },
      },

      '/api/projects/:id/conversations/:cid': {
        PATCH: async (req) => {
          const conv = getConversation(db, req.params.cid);
          if (!conv || conv.projectId !== req.params.id) {
            return json({ error: 'not found' }, 404);
          }
          const patch = await readJson(req).catch(() => ({}));
          const updated = updateConversation(db, req.params.cid, patch);
          return json({ conversation: updated });
        },
        DELETE: (req) => {
          const conv = getConversation(db, req.params.cid);
          if (!conv || conv.projectId !== req.params.id) {
            return json({ error: 'not found' }, 404);
          }
          deleteConversation(db, req.params.cid);
          return json({ ok: true });
        },
      },

      // ---- Messages ---------------------------------------------------------

      '/api/projects/:id/conversations/:cid/messages': {
        GET: (req) => {
          const conv = getConversation(db, req.params.cid);
          if (!conv || conv.projectId !== req.params.id) {
            return json({ error: 'conversation not found' }, 404);
          }
          return json({ messages: listMessages(db, req.params.cid) });
        },
      },

      '/api/projects/:id/conversations/:cid/messages/:mid': {
        PUT: async (req) => {
          const conv = getConversation(db, req.params.cid);
          if (!conv || conv.projectId !== req.params.id) {
            return json({ error: 'conversation not found' }, 404);
          }
          const m = await readJson(req).catch(() => ({}));
          if (m.id && m.id !== req.params.mid) {
            return json({ error: 'id mismatch' }, 400);
          }
          const saved = upsertMessage(db, req.params.cid, { ...m, id: req.params.mid });
          // Bump the parent project's updatedAt so the project list re-orders.
          updateProject(db, req.params.id, {});
          return json({ message: saved });
        },
      },

      // ---- Tabs -------------------------------------------------------------

      '/api/projects/:id/tabs': {
        GET: (req) => {
          if (!getProject(db, req.params.id)) {
            return json({ error: 'project not found' }, 404);
          }
          return json(listTabs(db, req.params.id));
        },
        PUT: async (req) => {
          if (!getProject(db, req.params.id)) {
            return json({ error: 'project not found' }, 404);
          }
          const { tabs = [], active = null } = await readJson(req).catch(() => ({}));
          if (!Array.isArray(tabs) || !tabs.every((t) => typeof t === 'string')) {
            return json({ error: 'tabs must be string[]' }, 400);
          }
          const result = setTabs(
            db,
            req.params.id,
            tabs,
            typeof active === 'string' ? active : null,
          );
          return json(result);
        },
      },

      // ---- Templates --------------------------------------------------------

      '/api/templates': {
        GET: () => json({ templates: listTemplates(db) }),
        POST: async (req) => {
          try {
            const { name, description, sourceProjectId } = await readJson(req);
            if (typeof name !== 'string' || !name.trim()) {
              return json({ error: 'name required' }, 400);
            }
            if (typeof sourceProjectId !== 'string') {
              return json({ error: 'sourceProjectId required' }, 400);
            }
            if (!getProject(db, sourceProjectId)) {
              return json({ error: 'source project not found' }, 404);
            }
            // Snapshot every HTML / sketch / text file in the source project.
            // We deliberately skip binary uploads — templates are about the
            // generated design, not the user's reference imagery.
            const files = await listFiles(PROJECTS_DIR, sourceProjectId);
            const snapshot = [];
            for (const f of files) {
              if (f.kind !== 'html' && f.kind !== 'text' && f.kind !== 'code') continue;
              const entry = await readProjectFile(PROJECTS_DIR, sourceProjectId, f.name);
              if (entry && Buffer.isBuffer(entry.buffer)) {
                snapshot.push({ name: f.name, content: entry.buffer.toString('utf8') });
              }
            }
            const t = insertTemplate(db, {
              id: randomId(),
              name: name.trim(),
              description: typeof description === 'string' ? description : null,
              sourceProjectId,
              files: snapshot,
              createdAt: Date.now(),
            });
            return json({ template: t });
          } catch (err) {
            return handledError(err, 400);
          }
        },
      },

      '/api/templates/:id': {
        GET: (req) => {
          const t = getTemplate(db, req.params.id);
          if (!t) return json({ error: 'not found' }, 404);
          return json({ template: t });
        },
        DELETE: (req) => {
          deleteTemplate(db, req.params.id);
          return json({ ok: true });
        },
      },

      '/api/skills': {
        GET: async () => {
          try {
            const skills = await listSkills(SKILLS_DIR);
            // Strip full body + on-disk dir from the listing — frontend fetches the
            // body via /api/skills/:id when needed (keeps the listing payload small).
            return json({
              skills: skills.map(({ body, dir: _dir, ...rest }) => ({
                ...rest,
                hasBody: typeof body === 'string' && body.length > 0,
              })),
            });
          } catch (err) {
            return json({ error: String(err) }, 500);
          }
        },
      },

      '/api/skills/:id': {
        GET: async (req) => {
          try {
            const skills = await listSkills(SKILLS_DIR);
            const skill = skills.find((s) => s.id === req.params.id);
            if (!skill) return json({ error: 'skill not found' }, 404);
            const { dir: _dir, ...serializable } = skill;
            return json(serializable);
          } catch (err) {
            return json({ error: String(err) }, 500);
          }
        },
      },

      '/api/design-systems': {
        GET: async () => {
          try {
            const systems = await listDesignSystems(DESIGN_SYSTEMS_DIR);
            return json({
              designSystems: systems.map(({ body, ...rest }) => rest),
            });
          } catch (err) {
            return json({ error: String(err) }, 500);
          }
        },
      },

      '/api/design-systems/:id': {
        GET: async (req) => {
          try {
            const body = await readDesignSystem(DESIGN_SYSTEMS_DIR, req.params.id);
            if (body === null) return json({ error: 'design system not found' }, 404);
            return json({ id: req.params.id, body });
          } catch (err) {
            return json({ error: String(err) }, 500);
          }
        },
      },

      // Showcase HTML for a design system — palette swatches, typography
      // samples, sample components, and the full DESIGN.md rendered as prose.
      // Built at request time from the on-disk DESIGN.md so any update to the
      // file shows up on the next view, no rebuild needed.
      '/api/design-systems/:id/preview': {
        GET: async (req) => {
          try {
            const body = await readDesignSystem(DESIGN_SYSTEMS_DIR, req.params.id);
            if (body === null) return text('not found', 404, 'text/plain');
            const html = renderDesignSystemPreview(req.params.id, body);
            return htmlResponse(html);
          } catch (err) {
            return text(String(err), 500, 'text/plain');
          }
        },
      },

      // Marketing-style showcase derived from the same DESIGN.md — full landing
      // page parameterised by the system's tokens. Same lazy-render strategy as
      // /preview: built at request time, no caching.
      '/api/design-systems/:id/showcase': {
        GET: async (req) => {
          try {
            const body = await readDesignSystem(DESIGN_SYSTEMS_DIR, req.params.id);
            if (body === null) return text('not found', 404, 'text/plain');
            const html = renderDesignSystemShowcase(req.params.id, body);
            return htmlResponse(html);
          } catch (err) {
            return text(String(err), 500, 'text/plain');
          }
        },
      },

      // Pre-built example HTML for a skill — what a typical artifact from this
      // skill looks like. Lets users browse skills without running an agent.
      //
      // The skill's `id` (from SKILL.md frontmatter `name`) can differ from its
      // on-disk folder name (e.g. id `magazine-web-ppt` lives in `skills/guizang-ppt/`),
      // so we resolve the actual directory via listSkills() rather than guessing.
      //
      // Resolution order:
      //   1. <skillDir>/example.html — fully-baked static example (preferred)
      //   2. <skillDir>/assets/template.html  +
      //      <skillDir>/assets/example-slides.html — assemble at request time
      //      by replacing the `<!-- SLIDES_HERE -->` marker with the snippet
      //      and patching the placeholder <title>. Lets a skill ship one
      //      canonical seed plus a small content fragment, so the example
      //      never drifts from the seed.
      //   3. <skillDir>/assets/template.html — raw template, no content slides
      //   4. <skillDir>/assets/index.html — generic fallback
      '/api/skills/:id/example': {
        GET: async (req) => {
          try {
            const skills = await listSkills(SKILLS_DIR);
            const skill = skills.find((s) => s.id === req.params.id);
            if (!skill) {
              return text('skill not found', 404, 'text/plain');
            }

            const baked = path.join(skill.dir, 'example.html');
            if (await pathExists(baked)) {
              return fileResponse(baked, 'text/html');
            }

            const tpl = path.join(skill.dir, 'assets', 'template.html');
            const slides = path.join(skill.dir, 'assets', 'example-slides.html');
            if ((await pathExists(tpl)) && (await pathExists(slides))) {
              try {
                const tplHtml = await Bun.file(tpl).text();
                const slidesHtml = await Bun.file(slides).text();
                const assembled = assembleExample(tplHtml, slidesHtml, skill.name);
                return htmlResponse(assembled);
              } catch {
                // Fall through to raw template on read failure.
              }
            }
            if (await pathExists(tpl)) {
              return fileResponse(tpl, 'text/html');
            }
            const idx = path.join(skill.dir, 'assets', 'index.html');
            if (await pathExists(idx)) {
              return fileResponse(idx, 'text/html');
            }
            return text(
              'no example.html, assets/template.html, or assets/index.html for this skill',
              404,
              'text/plain',
            );
          } catch (err) {
            return text(String(err), 500, 'text/plain');
          }
        },
      },

      '/api/upload': {
        POST: async (req) => {
          try {
            assertMultipart(req);
            assertContentLength(req, FILE_LIMIT * API_UPLOAD_MAX_FILES + 1024 * 1024);
            const form = await req.formData();
            const images = getFiles(form, 'images');
            if (images.length > API_UPLOAD_MAX_FILES) {
              return uploadError('LIMIT_FILE_COUNT', 'too many files', 400);
            }
            const files = [];
            for (const file of images) {
              assertFileSize(file, FILE_LIMIT);
              const originalName = file.name || 'upload';
              const tmpPath = path.join(UPLOAD_DIR, uploadTempName(originalName));
              await Bun.write(tmpPath, file);
              files.push({
                name: originalName,
                path: tmpPath,
                size: file.size,
              });
            }
            return json({ files });
          } catch (err) {
            return uploadHandledError(err);
          }
        },
      },

      // Persist a generated artifact (HTML) to disk so the user can re-open it
      // in their browser or hand it off. Returns the on-disk path + a served URL.
      // The body is also passed through the anti-slop linter; findings are
      // returned alongside the path so the UI can render a P0/P1 badge and the
      // chat layer can splice them into a system reminder for the agent.
      '/api/artifacts/save': {
        POST: async (req) => {
          try {
            const { identifier, title, html } = await readJson(req);
            if (typeof html !== 'string' || html.length === 0) {
              return json({ error: 'html required' }, 400);
            }
            const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
            const slug = sanitizeSlug(identifier || title || 'artifact');
            const dir = path.join(ARTIFACTS_DIR, `${stamp}-${slug}`);
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, 'index.html');
            await Bun.write(file, html);
            return json({
              path: file,
              url: `/artifacts/${path.basename(dir)}/index.html`,
            });
          } catch (err) {
            return json({ error: String(err) }, 500);
          }
        },
      },

      // Project files. Each project owns a flat folder under .od/projects/<id>/
      // containing every file the user has uploaded, pasted, sketched, or that
      // the agent has generated. Names are sanitized; paths are confined to the
      // project's own folder (see daemon/projects.js).
      '/api/projects/:id/files': {
        GET: async (req) => {
          try {
            const files = await listFiles(PROJECTS_DIR, req.params.id);
            return json({ files });
          } catch (err) {
            return json({ error: String(err) }, 400);
          }
        },
        POST: async (req) => {
          try {
            await ensureProject(PROJECTS_DIR, req.params.id);

            if (isMultipart(req)) {
              assertContentLength(req, FILE_LIMIT + 1024 * 1024);
              const form = await req.formData();
              const file = getFile(form, 'file');
              if (file) {
                assertFileSize(file, FILE_LIMIT);
                const desiredName = sanitizeName(getTextField(form, 'name') || file.name || 'upload');
                const buf = await fileToBuffer(file);
                const meta = await writeProjectFile(
                  PROJECTS_DIR,
                  req.params.id,
                  desiredName,
                  buf,
                );
                return json({ file: meta });
              }

              // Preserve prior behavior: even multipart requests
              // without a file can still carry text fields in req.body.
              return saveProjectTextFileFromInput(req.params.id, {
                name: getTextField(form, 'name'),
                content: getTextField(form, 'content'),
                encoding: getTextField(form, 'encoding'),
                artifactManifest: parseOptionalJsonField(getTextField(form, 'artifactManifest')),
              });
            }

            return saveProjectTextFileFromInput(req.params.id, await readJson(req));
          } catch (err) {
            if (err instanceof HttpError) return errorResponse(err);
            return json({ error: 'upload failed' }, 500);
          }
        },
      },

      '/api/projects/:id/raw/*': {
        GET: async (req) => {
          try {
            const relPath = getProjectWildcard(req, req.params.id, 'raw');
            const file = await readProjectFile(PROJECTS_DIR, req.params.id, relPath);
            return new Response(file.buffer, {
              headers: { 'Content-Type': file.mime || 'application/octet-stream' },
            });
          } catch (err) {
            const code = err && err.code === 'ENOENT' ? 404 : 400;
            return json({ error: String(err) }, code);
          }
        },
        DELETE: async (req) => {
          try {
            const relPath = getProjectWildcard(req, req.params.id, 'raw');
            await deleteProjectFile(PROJECTS_DIR, req.params.id, relPath);
            return json({ ok: true });
          } catch (err) {
            const code = err && err.code === 'ENOENT' ? 404 : 400;
            return json({ error: String(err) }, code);
          }
        },
      },

      '/api/projects/:id/files/:name/preview': {
        GET: async (req) => {
          try {
            const file = await readProjectFile(PROJECTS_DIR, req.params.id, req.params.name);
            const preview = await buildDocumentPreview(file);
            return json(preview);
          } catch (err) {
            const status = err && err.statusCode ? err.statusCode : err && err.code === 'ENOENT' ? 404 : 400;
            return json({ error: err?.message || 'preview unavailable' }, status);
          }
        },
      },

      '/api/projects/:id/files/:name': {
        GET: async (req) => {
          try {
            const file = await readProjectFile(PROJECTS_DIR, req.params.id, req.params.name);
            return new Response(file.buffer, {
              headers: { 'Content-Type': file.mime || 'application/octet-stream' },
            });
          } catch (err) {
            const code = err && err.code === 'ENOENT' ? 404 : 400;
            return json({ error: String(err) }, code);
          }
        },
        DELETE: async (req) => {
          try {
            await deleteProjectFile(PROJECTS_DIR, req.params.id, req.params.name);
            return json({ ok: true });
          } catch (err) {
            const code = err && err.code === 'ENOENT' ? 404 : 400;
            return json({ error: String(err) }, code);
          }
        },
      },

      // Multi-file upload that the chat composer uses for paste/drop/picker.
      // Files land flat in the project folder; the response carries the same
      // metadata as listFiles so the client can stage them as ChatAttachments
      // without a separate refetch.
      '/api/projects/:id/upload': {
        POST: async (req) => {
          try {
            assertMultipart(req);
            assertContentLength(req, FILE_LIMIT * PROJECT_UPLOAD_MAX_FILES + 1024 * 1024);
            const dir = await ensureProject(PROJECTS_DIR, req.params.id);
            const form = await req.formData();
            const incoming = getFiles(form, 'files');
            if (incoming.length > PROJECT_UPLOAD_MAX_FILES) {
              return uploadError('LIMIT_FILE_COUNT', 'too many files', 400);
            }

            const out = [];
            for (const file of incoming) {
              assertFileSize(file, FILE_LIMIT);
              // Reuse the same sanitiser used everywhere else, then prepend a
              // base36 timestamp so multiple uploads with the same original name
              // don't clobber each other.
              const originalName = file.name || 'upload';
              const safe = sanitizeName(originalName);
              const filename = `${Date.now().toString(36)}-${safe}`;
              const dest = path.join(dir, filename);
              await Bun.write(dest, file);
              try {
                const stat = await fs.promises.stat(dest);
                out.push({
                  name: filename,
                  path: filename,
                  size: stat.size,
                  mtime: stat.mtimeMs,
                  originalName,
                });
              } catch {
                // skip files that vanished mid-flight
              }
            }
            return json({ files: out });
          } catch (err) {
            return uploadHandledError(err);
          }
        },
      },
    },

    async fetch(req) {
      const url = new URL(req.url);

      // Static files served from runtime artifacts and shared frame assets.
      if (url.pathname === '/artifacts' || url.pathname.startsWith('/artifacts/')) {
        return serveStatic(req, '/artifacts', ARTIFACTS_DIR);
      }
      if (url.pathname === '/frames' || url.pathname.startsWith('/frames/')) {
        return serveStatic(req, '/frames', FRAMES_DIR);
      }

      return json({ error: 'not found' }, 404);
    },

    error(error) {
      console.error(error);
      const message = Bun.env.NODE_ENV === 'production' ? 'Internal Server Error' : String(error);
      return json({ error: message }, 500);
    },
  });

  const url = `http://127.0.0.1:${server.port}`;
  return returnServer ? { url, server } : url;
}

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers });
}

function text(body, status = 200, contentType = 'text/plain; charset=utf-8') {
  return new Response(body, {
    status,
    headers: { 'Content-Type': contentType },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function fileResponse(filePath, contentType) {
  const file = Bun.file(filePath);
  const headers = contentType ? { 'Content-Type': contentType } : undefined;
  return new Response(file, { headers });
}

function errorResponse(err) {
  if (err instanceof HttpError) {
    if (err.payload) return json(err.payload, err.status);
    if (err.code) return uploadError(err.code, err.message, err.status);
    return json({ error: err.message }, err.status);
  }
  return json({ error: String(err) }, 500);
}

function handledError(err, defaultStatus = 500) {
  if (err instanceof HttpError) return errorResponse(err);
  return json({ error: String(err) }, defaultStatus);
}

function uploadHandledError(err) {
  if (err instanceof HttpError) return errorResponse(err);
  return uploadError('UPLOAD_ERROR', 'upload failed', 500);
}

function uploadError(code, error, status) {
  return json({ code, error }, status);
}

function isMultipart(req) {
  return (req.headers.get('Content-Type') || '').toLowerCase().includes('multipart/form-data');
}

function assertMultipart(req) {
  if (!isMultipart(req)) {
    throw new HttpError(400, 'expected multipart/form-data');
  }
}

function assertContentLength(req, maxBytes) {
  const value = req.headers.get('Content-Length');
  if (!value) return;
  const length = Number(value);
  if (Number.isFinite(length) && length > maxBytes) {
    throw new HttpError(413, 'file too large', { code: 'LIMIT_FILE_SIZE' });
  }
}

async function readJson(req, maxBytes = JSON_LIMIT) {
  const body = await readBody(req, maxBytes);
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

async function readBody(req, maxBytes) {
  const value = req.headers.get('Content-Length');
  if (value) {
    const length = Number(value);
    if (Number.isFinite(length) && length > maxBytes) {
      throw new HttpError(413, 'request body too large');
    }
  }
  const buffer = Buffer.from(await req.arrayBuffer());
  if (buffer.length > maxBytes) {
    throw new HttpError(413, 'request body too large');
  }
  return buffer;
}

function getFile(form, fieldName) {
  const value = form.get(fieldName);
  return isFile(value) ? value : null;
}

function getFiles(form, fieldName) {
  return form.getAll(fieldName).filter(isFile);
}

function getTextField(form, fieldName) {
  const value = form.get(fieldName);
  return typeof value === 'string' ? value : null;
}

function isFile(value) {
  return (
    value &&
    typeof value === 'object' &&
    typeof value.arrayBuffer === 'function' &&
    typeof value.size === 'number'
  );
}

function assertFileSize(file, maxBytes) {
  if (file.size > maxBytes) {
    throw new HttpError(413, 'file too large', { code: 'LIMIT_FILE_SIZE' });
  }
}

async function fileToBuffer(file) {
  return Buffer.from(await file.arrayBuffer());
}

async function saveProjectTextFileFromInput(projectId, input) {
  const { name, content, encoding, artifactManifest } = input || {};
  if (typeof name !== 'string' || typeof content !== 'string') {
    return json({ error: 'name and content required' }, 400);
  }
  if (artifactManifest !== undefined && artifactManifest !== null) {
    const validated = validateArtifactManifestInput(artifactManifest, name);
    if (!validated.ok) {
      return json({ error: `invalid artifactManifest: ${validated.error}` }, 400);
    }
  }
  const buf =
    encoding === 'base64'
      ? Buffer.from(content, 'base64')
      : Buffer.from(content, 'utf8');
  const meta = await writeProjectFile(PROJECTS_DIR, projectId, name, buf, {
    artifactManifest,
  });
  return json({ file: meta });
}

function parseOptionalJsonField(value) {
  if (value === null || value === undefined || value === '') return undefined;
  try {
    return JSON.parse(value);
  } catch {
    throw new HttpError(400, 'invalid artifactManifest');
  }
}

function uploadTempName(originalName) {
  const safe = String(originalName || 'upload').replace(/[^\w.\-]/g, '_');
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`;
}

async function serveStatic(req, prefix, root) {
  const url = new URL(req.url);
  let relPath = url.pathname.slice(prefix.length);
  if (!relPath || relPath === '/') relPath = '/index.html';

  let decoded;
  try {
    decoded = decodeURIComponent(relPath.replace(/^\/+/, ''));
  } catch {
    return text('bad request', 400, 'text/plain');
  }

  const normalized = path.normalize(decoded);
  if (normalized.startsWith('..') || path.isAbsolute(normalized)) {
    return text('forbidden', 403, 'text/plain');
  }

  const rootResolved = path.resolve(root);
  const fullPath = path.resolve(rootResolved, normalized);
  if (fullPath !== rootResolved && !fullPath.startsWith(rootResolved + path.sep)) {
    return text('forbidden', 403, 'text/plain');
  }

  const file = Bun.file(fullPath);
  if (!(await file.exists())) {
    return text('not found', 404, 'text/plain');
  }

  return new Response(file);
}

function getProjectWildcard(req, projectId, segment) {
  const pathname = new URL(req.url).pathname;
  const marker = `/api/projects/${projectId}/${segment}/`;
  const index = pathname.indexOf(marker);
  const raw = index >= 0 ? pathname.slice(index + marker.length) : '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// Assemble a skill's example deck from its seed template + a slides
// snippet. The seed contains the full CSS / WebGL / nav-JS shell with a
// `<!-- SLIDES_HERE -->` marker; the snippet contributes the actual
// `<section class="slide ...">` content. We also patch the placeholder <title>
// so the iframe's tab name reads as the skill, not the "[必填] 替换为 PPT 标题" stub.
function assembleExample(tplHtml, slidesHtml, skillName) {
  const slidesMarker = /<!--\s*SLIDES_HERE\s*-->/i;
  const titleTag = /<title>[^<]*<\/title>/i;
  const safeTitle = `${skillName || 'Magazine Web PPT'} · Example Deck`;
  const withSlides = slidesMarker.test(tplHtml)
    ? tplHtml.replace(slidesMarker, slidesHtml)
    : tplHtml.replace(/<\/body>/i, `${slidesHtml}</body>`);
  return titleTag.test(withSlides)
    ? withSlides.replace(titleTag, `<title>${escapeHtml(safeTitle)}</title>`)
    : withSlides;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizeSlug(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'artifact';
}

async function pathExists(value) {
  try {
    await fs.promises.stat(value);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function randomId() {
  return randomUUID();
}
