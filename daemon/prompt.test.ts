import { describe, expect, test } from "bun:test";
import { composeProjectPrompt } from "./prompt.js";

describe("composeProjectPrompt", () => {
  test("returns a complete daemon-owned prompt with cwd and file list", async () => {
    const prompt = await composeProjectPrompt({
      project: {
        id: "demo",
        name: "Demo",
        skillId: null,
        designSystemId: null,
        metadata: { kind: "prototype", fidelity: "high-fidelity" },
      },
      projectFiles: [{ name: "index.html" }] as any[],
      skillsRoot: "/repo/skills",
      designSystemsRoot: "/repo/design-systems",
      projectsRoot: "/repo/.od/projects",
      listSkills: async () => [],
      listDesignSystems: async () => [],
      readDesignSystem: async () => null,
      projectDir: (root: string, id: string) => `${root}/${id}`,
    });

    expect(prompt).toContain("# Instructions (read first)");
    expect(prompt).toContain("OD core directives");
    expect(prompt).toContain("## Project metadata");
    expect(prompt).toContain("Your working directory: /repo/.od/projects/demo");
    expect(prompt).toContain("- index.html");
  });
});
