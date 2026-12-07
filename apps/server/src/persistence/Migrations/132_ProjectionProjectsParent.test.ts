import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration0132 from "./132_ProjectionProjectsParent.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("132_ProjectionProjectsParent", (it) => {
  it.effect("keeps existing projects at the top level and indexes the parent", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        )
        VALUES ('college', 'College', '/work/college', '[]', '2026-12-06', '2026-12-06')
      `;
      yield* runMigrations();

      const rows = yield* sql<{ readonly parentProjectId: string | null }>`
        SELECT parent_project_id AS "parentProjectId" FROM projection_projects
      `;

      assert.deepStrictEqual(rows, [{ parentProjectId: null }]);
      // A database that already has the column takes the migration again unharmed.
      yield* Migration0132;

      const indexes = yield* sql<{ readonly name: string }>`
        PRAGMA index_list(projection_projects)
      `;

      assert.isTrue(
        indexes.some((index) => index.name === "projection_projects_parent_project_id_idx"),
      );
    }),
  );
});
