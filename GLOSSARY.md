# T3 Code chats and routing

Where a conversation with an agent starts, and how T3 Code decides. This context covers threads that belong to a project, threads that do not, and the choice between them when a user presses send on a new thread. Wider shared vocabulary lives in [docs/internals/00_glossary.md](./docs/internals/00_glossary.md).

## Language

**Project**:
A folder the user adds on an environment, with its own threads and settings.
_Avoid_: Workspace, repo

**Sub-project**:
A **Project** that sits inside another **Project**, to any depth. It keeps its own threads, folder, instructions and context.
_Avoid_: Child project, subfolder, folder, group

**Parent**:
A **Project** that has **Sub-projects**. It is still a full project, with its own threads, folder, instructions and context. Its instructions and context apply to everything inside it.
_Avoid_: Folder, container, group

**Path**:
The titles of a **Project**'s **Parents** from the top down, then its own title, joined with " / ", as in "College / CO510". It tells apart projects that share a title.
_Avoid_: Breadcrumb, full name, location

**Top-level project**:
A **Project** with no **Parent**.
_Avoid_: Root project, orphan project

**Chat**:
A thread outside every user **Project**. It lives in **Chats**, in a folder of its own, and has no coding controls.
_Avoid_: No-project thread, scratch thread, loose thread

**Chats**:
The **System project** that holds every **Chat**. It appears in the sidebar, the composer chip, and the command palette under this name. **Chats** is never a **Parent** or a **Sub-project**.
_Avoid_: No project, Scratch, Unassigned

**System project**:
A project that T3 Code creates and owns, which the user cannot delete or configure. **Chats** is the only one.
_Avoid_: Hidden project, built-in project, virtual project

**Auto**:
The composer chip choice that asks **Jev** where a new thread should start. It sends to a **Project** only when **Jev** picks one, and otherwise sends a **Chat**.
_Avoid_: Smart routing, last-used project

**Jev**:
The project router. It reads a first message and the user's **Projects**, then names the one best match or reports a **No-match**.
_Avoid_: The router, the model, the decider

**No-match**:
The outcome when **Jev** answered and no **Project** fit the message well enough. The message is sent as a **Chat**.
_Avoid_: Miss, fallback, no result

**Skip**:
The outcome when **Jev** gave no answer because routing is off, its API key is missing or rejected, or **Jev** did not reply in time. The message is sent as a **Chat**, and the user is told why.
_Avoid_: Failure, error, timeout
