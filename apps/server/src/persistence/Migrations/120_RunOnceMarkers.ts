import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS run_once_markers (
      name TEXT PRIMARY KEY,
      completed_at TEXT NOT NULL
    )
  `;
});
