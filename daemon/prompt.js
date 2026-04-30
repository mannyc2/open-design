import { composeSystemPrompt } from './prompts/system.ts';

/**
 * @param {{
 *   project: any,
 *   projectFiles?: any[],
 *   skillsRoot: string,
 *   designSystemsRoot: string,
 *   projectsRoot: string,
 *   template?: any,
 *   listSkills: (root: string) => Promise<any[]>,
 *   listDesignSystems: (root: string) => Promise<any[]>,
 *   readDesignSystem: (root: string, id: string) => Promise<string | null>,
 *   projectDir: (root: string, id: string) => string,
 * }} input
 */
export async function composeProjectPrompt({
  project,
  projectFiles = [],
  skillsRoot,
  designSystemsRoot,
  projectsRoot,
  template,
  listSkills,
  listDesignSystems,
  readDesignSystem,
  projectDir,
}) {
  if (!project) {
    const err = new Error('project not found');
    err.statusCode = 404;
    throw err;
  }

  const skill = await resolveSkill(project, skillsRoot, listSkills);
  const designSystem = await resolveDesignSystem(
    project,
    designSystemsRoot,
    listDesignSystems,
    readDesignSystem,
  );

  const systemPrompt = composeSystemPrompt({
    skillBody: skill?.body,
    skillName: skill?.name,
    skillMode: skill?.mode,
    designSystemBody: designSystem?.body,
    designSystemTitle: designSystem?.title,
    metadata: project.metadata,
    template,
  });

  const cwd = projectDir(projectsRoot, project.id);
  const port = process.env.OD_PORT || '7456';
  const previewBase = `http://127.0.0.1:${port}/api/projects/${encodeURIComponent(project.id)}/raw`;

  const filesListBlock = projectFiles.length
    ? `\nFiles already in this folder (do NOT overwrite unless the user asks; pick a fresh, descriptive name for new artifacts):\n${projectFiles
        .map((f) => `- ${f.name}`)
        .join('\n')}`
    : '\nThis folder is empty. Choose a clear, descriptive filename for whatever you create.';

  const cwdHint = `\n\nYour working directory: ${cwd}\nWrite project files relative to it (e.g. \`index.html\`, \`assets/x.png\`).

Preview URL: ${previewBase}/index.html
(For any file: ${previewBase}/<filename>)

After creating or updating files, tell the user the preview URL so they can open it in a browser. Mention it once after your first artifact is written — don't repeat it every turn.${filesListBlock}`;

  return `# Instructions (read first)\n\n${systemPrompt.trim()}${cwdHint}`;
}

async function resolveSkill(project, skillsRoot, listSkills) {
  if (!project.skillId) return null;
  const skills = await listSkills(skillsRoot);
  const skill = skills.find((s) => s.id === project.skillId);
  if (!skill) {
    const err = new Error(`skill not found: ${project.skillId}`);
    err.statusCode = 422;
    throw err;
  }
  return skill;
}

async function resolveDesignSystem(
  project,
  designSystemsRoot,
  listDesignSystems,
  readDesignSystem,
) {
  if (!project.designSystemId) return null;
  const [systems, body] = await Promise.all([
    listDesignSystems(designSystemsRoot),
    readDesignSystem(designSystemsRoot, project.designSystemId),
  ]);
  if (body === null) {
    const err = new Error(`design system not found: ${project.designSystemId}`);
    err.statusCode = 422;
    throw err;
  }
  const summary = systems.find((s) => s.id === project.designSystemId);
  return {
    title: summary?.title ?? project.designSystemId,
    body,
  };
}
