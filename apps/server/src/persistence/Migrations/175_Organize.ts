import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The Organize board. A group's `kind` is `project` (chats proposed for `project_id`) or `new`
  // (chats that share a topic, to become a project named `name` inside `parent_project_id`).
  yield* sql`
    CREATE TABLE IF NOT EXISTS organize_groups (
      group_id TEXT PRIMARY KEY,
      position INTEGER NOT NULL,
      kind TEXT NOT NULL,
      project_id TEXT,
      name TEXT,
      parent_project_id TEXT,
      status TEXT NOT NULL,
      accepted_project_id TEXT,
      unseen INTEGER NOT NULL
    )
  `;
  // `original_folder` is the chat's Chats folder when accept moved it, so undo can put it back.
  yield* sql`
    CREATE TABLE IF NOT EXISTS organize_group_chats (
      group_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      state TEXT NOT NULL,
      note TEXT,
      original_folder TEXT,
      PRIMARY KEY (group_id, thread_id)
    )
  `;
  // Chats on one topic, too few to propose yet. Noticing asks Jev about the representative.
  yield* sql`
    CREATE TABLE IF NOT EXISTS organize_clusters (
      representative_id TEXT PRIMARY KEY,
      position INTEGER NOT NULL,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      activity_at INTEGER NOT NULL,
      member_ids_json TEXT NOT NULL
    )
  `;
  // A chat the user kept out of a project; Organize does not propose that pair again.
  yield* sql`
    CREATE TABLE IF NOT EXISTS organize_rejected_pairs (
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, project_id)
    )
  `;
  // A chat the user kept out of a new group; Organize does not group it again.
  yield* sql`
    CREATE TABLE IF NOT EXISTS organize_excluded_chats (
      thread_id TEXT PRIMARY KEY
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS organize_last_sweep (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      status_json TEXT NOT NULL
    )
  `;
});
