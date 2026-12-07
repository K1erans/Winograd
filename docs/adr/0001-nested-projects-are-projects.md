# A folder of projects is a project with a parent link

Users asked to group projects, for example "College" holding "CO510" and "CO520". We decided that the container is itself a normal project and that nesting is one optional parent link on a project, to any depth, instead of adding a separate folder entity. One concept keeps threads, instructions, context and routing working at every level: you can chat in College, its instructions and context flow down to CO510, and the router can send a general message to College and a course question to CO510.

## Considered Options

- **A label-only folder entity.** Simpler to explain, but it is a second concept with its own storage, commands and UI, it cannot hold threads, instructions or context, and the router would have nowhere to send a message that is about the folder as a whole.
- **Deriving the tree from folders on disk.** Rejected because existing projects must be nestable without moving their files; open editors, worktrees and remotes depend on their paths.

## Consequences

- Nesting an existing project never moves it on disk, so the sidebar tree and the folder tree can differ. Only sub-projects created inside a parent live inside its folder.
- Inheritance flows down only: a thread sees its ancestors' instructions and context, never a sibling's or a descendant's.
- Deleting a project that still has sub-projects is refused; archiving cascades.
