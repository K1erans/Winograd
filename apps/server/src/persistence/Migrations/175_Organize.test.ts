import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration0175 from "./175_Organize.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("175_Organize", (it) => {
  it.effect("creates an empty board that a second run leaves alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO organize_groups (group_id, position, kind, project_id, status, unseen)
        VALUES ('group-1', 0, 'project', 'college', 'proposed', 0)
      `;
      yield* Migration0175;

      const groups = yield* sql<{ readonly groupId: string }>`
        SELECT group_id AS "groupId" FROM organize_groups
      `;

      assert.deepStrictEqual(groups, [{ groupId: "group-1" }]);
    }),
  );
});
