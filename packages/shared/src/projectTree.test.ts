import { describe, expect, it } from "vite-plus/test";

import { buildProjectTree, moveRejection, PROJECT_PATH_SEPARATOR } from "./projectTree.ts";

interface Row {
  readonly id: string;
  readonly title: string;
  readonly parentProjectId?: string | null | undefined;
  readonly activity: number;
}

const college: Row = { id: "college", title: "College", parentProjectId: null, activity: 1 };
const co510: Row = { id: "co510", title: "CO510", parentProjectId: "college", activity: 2 };
const assignment2: Row = { id: "a2", title: "Assignment 2", parentProjectId: "co510", activity: 9 };
const co520: Row = { id: "co520", title: "CO520", parentProjectId: "college", activity: 5 };
const personal: Row = { id: "personal", title: "Personal", activity: 3 };

const collegeTree = () => buildProjectTree([college, co510, assignment2, co520, personal]);
const ids = (projects: ReadonlyArray<Row>) => projects.map((project) => project.id);

describe("buildProjectTree", () => {
  it("keeps input order for roots and children", () => {
    const tree = collegeTree();
    expect(ids(tree.roots)).toEqual(["college", "personal"]);
    expect(ids(tree.childrenOf("college"))).toEqual(["co510", "co520"]);
    expect(ids(tree.childrenOf("co510"))).toEqual(["a2"]);
    expect(tree.childrenOf("a2")).toEqual([]);
  });

  it("puts children before their parent in input without changing the shape", () => {
    const tree = buildProjectTree([assignment2, co520, co510, college]);
    expect(ids(tree.roots)).toEqual(["college"]);
    expect(ids(tree.childrenOf("college"))).toEqual(["co520", "co510"]);
    expect(ids(tree.descendants("college"))).toEqual(["co520", "co510", "a2"]);
  });

  it("looks projects and parents up by id", () => {
    const tree = collegeTree();
    expect(tree.get("a2")).toBe(assignment2);
    expect(tree.parentOf("a2")).toBe(co510);
    expect(tree.parentOf("college")).toBeUndefined();
  });

  it("lists ancestors outermost first, without the project itself", () => {
    const tree = collegeTree();
    expect(ids(tree.ancestors("a2"))).toEqual(["college", "co510"]);
    expect(tree.ancestors("college")).toEqual([]);
  });

  it("lists descendants depth-first in pre-order", () => {
    const tree = collegeTree();
    expect(ids(tree.descendants("college"))).toEqual(["co510", "a2", "co520"]);
    expect(ids(tree.descendants("co510"))).toEqual(["a2"]);
    expect(tree.descendants("a2")).toEqual([]);
  });

  it("measures depth from the root", () => {
    const tree = collegeTree();
    expect(tree.depth("college")).toBe(0);
    expect(tree.depth("co510")).toBe(1);
    expect(tree.depth("a2")).toBe(2);
    expect(tree.depth("personal")).toBe(0);
  });

  it("builds the path and its label", () => {
    const tree = collegeTree();
    expect(ids(tree.path("a2"))).toEqual(["college", "co510", "a2"]);
    expect(tree.pathLabel("a2")).toBe("College / CO510 / Assignment 2");
    expect(tree.pathLabel("college")).toBe("College");
    expect(PROJECT_PATH_SEPARATOR).toBe(" / ");
  });

  it("takes the max of a value over a project and its descendants", () => {
    const tree = collegeTree();
    const activity = (project: Row) => project.activity;
    expect(tree.subtreeMax("college", activity)).toBe(9);
    expect(tree.subtreeMax("co520", activity)).toBe(5);
    expect(tree.subtreeMax("personal", activity)).toBe(3);
  });

  it("returns a flat list unchanged when no project has a parent", () => {
    const flat = [
      personal,
      { ...college, parentProjectId: undefined },
      { id: "x", title: "X", activity: 0 },
    ];

    const tree = buildProjectTree(flat);
    expect(tree.roots).toEqual(flat);
    expect(flat.every((project) => tree.childrenOf(project.id).length === 0)).toBe(true);
    expect(flat.map((project) => tree.pathLabel(project.id))).toEqual(["Personal", "College", "X"]);
  });

  it("treats a project whose parent is missing as a root", () => {
    const orphan: Row = { id: "orphan", title: "Orphan", parentProjectId: "gone", activity: 0 };
    const tree = buildProjectTree([college, orphan]);
    expect(ids(tree.roots)).toEqual(["college", "orphan"]);
    expect(tree.parentOf("orphan")).toBeUndefined();
    expect(tree.depth("orphan")).toBe(0);
    expect(tree.pathLabel("orphan")).toBe("Orphan");
  });

  it("turns a two-project cycle into roots and keeps what hangs below it", () => {
    const a: Row = { id: "a", title: "A", parentProjectId: "b", activity: 0 };
    const b: Row = { id: "b", title: "B", parentProjectId: "a", activity: 0 };
    const c: Row = { id: "c", title: "C", parentProjectId: "a", activity: 0 };
    const tree = buildProjectTree([a, b, c]);
    expect(ids(tree.roots)).toEqual(["a", "b"]);
    expect(ids(tree.childrenOf("a"))).toEqual(["c"]);
    expect(tree.ancestors("a")).toEqual([]);
    expect(ids(tree.descendants("a"))).toEqual(["c"]);
    expect(tree.pathLabel("c")).toBe("A / C");
  });

  it("turns a self-parented project into a root", () => {
    const loop: Row = { id: "loop", title: "Loop", parentProjectId: "loop", activity: 4 };
    const tree = buildProjectTree([loop]);
    expect(ids(tree.roots)).toEqual(["loop"]);
    expect(tree.childrenOf("loop")).toEqual([]);
    expect(tree.depth("loop")).toBe(0);
    expect(tree.subtreeMax("loop", (project) => project.activity)).toBe(4);
  });

  it("keeps the first project when ids repeat", () => {
    const duplicate: Row = {
      id: "co510",
      title: "CO510 again",
      parentProjectId: null,
      activity: 99,
    };

    const tree = buildProjectTree([college, co510, duplicate, assignment2]);
    expect(tree.get("co510")).toBe(co510);
    expect(ids(tree.roots)).toEqual(["college"]);
    expect(ids(tree.descendants("college"))).toEqual(["co510", "a2"]);
    expect(tree.subtreeMax("college", (project) => project.activity)).toBe(9);
  });

  it("handles empty input", () => {
    const tree = buildProjectTree<Row>([]);
    expect(tree.roots).toEqual([]);
    expect(tree.get("college")).toBeUndefined();
  });

  it("keeps siblings with the same title apart", () => {
    const first: Row = { id: "n1", title: "Notes", parentProjectId: "college", activity: 0 };
    const second: Row = { id: "n2", title: "Notes", parentProjectId: "college", activity: 0 };
    const tree = buildProjectTree([college, first, second]);
    expect(ids(tree.childrenOf("college"))).toEqual(["n1", "n2"]);
    expect(tree.pathLabel("n1")).toBe("College / Notes");
    expect(tree.pathLabel("n2")).toBe("College / Notes");
  });

  it("answers empty for an unknown id", () => {
    const tree = collegeTree();
    expect(tree.get("nope")).toBeUndefined();
    expect(tree.parentOf("nope")).toBeUndefined();
    expect(tree.childrenOf("nope")).toEqual([]);
    expect(tree.ancestors("nope")).toEqual([]);
    expect(tree.descendants("nope")).toEqual([]);
    expect(tree.depth("nope")).toBe(0);
    expect(tree.path("nope")).toEqual([]);
    expect(tree.pathLabel("nope")).toBe("");
    expect(tree.subtreeMax("nope", (project) => project.activity)).toBe(0);
  });
});

describe("moveRejection", () => {
  it("rejects moving a project into itself", () => {
    expect(moveRejection(collegeTree(), "co510", "co510")).toBe("self");
  });

  it("rejects moving a project into one of its descendants", () => {
    const tree = collegeTree();
    expect(moveRejection(tree, "college", "a2")).toBe("descendant");
    expect(moveRejection(tree, "college", "co510")).toBe("descendant");
  });

  it("rejects a parent that is not in the tree", () => {
    expect(moveRejection(collegeTree(), "co510", "gone")).toBe("unknown-parent");
  });

  it("accepts a valid move", () => {
    const tree = collegeTree();
    expect(moveRejection(tree, "a2", "co520")).toBeNull();
    expect(moveRejection(tree, "college", "personal")).toBeNull();
    expect(moveRejection(tree, "a2", "college")).toBeNull();
  });

  it("always accepts moving to the top level", () => {
    const tree = collegeTree();
    expect(moveRejection(tree, "a2", null)).toBeNull();
    expect(moveRejection(tree, "college", null)).toBeNull();
  });
});
