import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectContext from "./ProjectContext.ts";

const projectId = ProjectId.make("project:context-test");

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "project-context-test" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layer)("ProjectContext", (it) => {
  it.effect("keeps text, links folders, and removes entries without touching linked folders", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const empty = yield* ProjectContext.readForAgents(projectId);
      assert.deepEqual(empty.entries, []);

      yield* ProjectContext.addText({ projectId, title: "Style guide", contents: "Be brief." });

      const twice = yield* ProjectContext.addText({
        projectId,
        title: "Style guide",
        contents: "Be briefer.",
      });

      assert.sameMembers(
        twice.entries.map((entry) => entry.name),
        ["Style guide.md", "Style guide (2).md"],
      );
      assert.equal(
        yield* fs.readFileString(path.join(twice.directory, "Style guide (2).md")),
        "Be briefer.",
      );

      const linkedFolder = yield* fs.makeTempDirectoryScoped({ prefix: "linked-designs" });
      yield* fs.writeFileString(path.join(linkedFolder, "a.txt"), "a");

      const linked = yield* ProjectContext.linkFolder({ projectId, path: linkedFolder });
      const link = linked.entries.find((entry) => entry.kind === "link");
      assert.equal(link?.target, linkedFolder);

      const unlinked = yield* ProjectContext.remove({ projectId, name: link?.name ?? "" });
      assert.isFalse(unlinked.entries.some((entry) => entry.kind === "link"));
      assert.isTrue(yield* fs.exists(path.join(linkedFolder, "a.txt")));
    }),
  );

  it.effect("deletes a project's context without touching linked folders", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const deleted = ProjectId.make("project:context-deleted");
      const linkedFolder = yield* fs.makeTempDirectoryScoped({ prefix: "linked-notes" });
      yield* fs.writeFileString(path.join(linkedFolder, "a.txt"), "a");

      yield* ProjectContext.addText({ projectId: deleted, title: "Notes", contents: "Hi." });

      const { directory } = yield* ProjectContext.linkFolder({
        projectId: deleted,
        path: linkedFolder,
      });

      assert.isTrue(yield* ProjectContext.removeAll(deleted));
      assert.isFalse(yield* fs.exists(directory));
      assert.isTrue(yield* fs.exists(path.join(linkedFolder, "a.txt")));
      assert.isTrue(yield* ProjectContext.removeAll(deleted));
    }),
  );

  it.effect("keeps a deleted project's context that another project links", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const deleted = ProjectId.make("project:context-shared");

      const { directory } = yield* ProjectContext.addText({
        projectId: deleted,
        title: "Shared",
        contents: "Used elsewhere.",
      });

      yield* ProjectContext.linkFolder({
        projectId: ProjectId.make("project:context-borrower"),
        path: directory,
      });

      assert.isFalse(yield* ProjectContext.removeAll(deleted));
      assert.isTrue(yield* fs.exists(directory));
    }),
  );

  it.effect("refuses names that leave the context folder", () =>
    Effect.gen(function* () {
      const escaped = yield* ProjectContext.remove({ projectId, name: "../secrets" }).pipe(
        Effect.flip,
      );

      assert.equal(escaped._tag, "ProjectContextError");

      const folderItself = yield* ProjectContext.remove({ projectId, name: "notes/.." }).pipe(
        Effect.flip,
      );

      assert.equal(folderItself._tag, "ProjectContextError");

      const relative = yield* ProjectContext.linkFolder({ projectId, path: "relative/dir" }).pipe(
        Effect.flip,
      );

      assert.equal(relative.message, "Pick a folder by its full path.");
    }),
  );
});

it("keeps uploaded paths inside the context folder", () => {
  assert.deepEqual(ProjectContext.safeContextRelativePath("../../etc/passwd"), ["etc", "passwd"]);
  assert.deepEqual(ProjectContext.safeContextRelativePath("docs\\a:b.md"), ["docs", "a b.md"]);
  assert.equal(ProjectContext.safeContextRelativePath(".."), null);
  assert.equal(ProjectContext.safeContextName("...hidden"), "hidden");
  assert.equal(ProjectContext.safeContextName("name. "), "name");
});
