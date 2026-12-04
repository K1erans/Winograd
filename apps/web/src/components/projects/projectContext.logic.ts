const OWNER_REPOSITORY = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/u;

/** Reads "owner/repository" or a clone URL; null when it names no repository. */
export function githubCloneTarget(
  input: string,
): { readonly remoteUrl: string; readonly name: string } | null {
  const value = input.trim();
  const shorthand = OWNER_REPOSITORY.exec(value);

  if (shorthand !== null) {
    const [, owner, name] = shorthand;

    return owner && name ? { remoteUrl: `https://github.com/${owner}/${name}.git`, name } : null;
  }

  const scp = /^git@[\w.-]+:(.+)$/u.exec(value);
  let path: string;

  if (scp?.[1] !== undefined) {
    path = scp[1];
  } else {
    let url: URL;

    try {
      url = new URL(value);
    } catch {
      return null;
    }

    if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "ssh:") {
      return null;
    }

    path = url.pathname;
  }

  const name = path
    .replace(/\/+$/u, "")
    .split("/")
    .at(-1)
    ?.replace(/\.git$/u, "");

  return name && /^[\w.-]+$/u.test(name) && name !== "." && name !== ".."
    ? { remoteUrl: value, name }
    : null;
}

/** Joins a name onto a path from the host, using the host's separator. */
export function joinHostPath(directory: string, name: string): string {
  const separator = directory.includes("\\") && !directory.includes("/") ? "\\" : "/";

  return directory.endsWith(separator) ? `${directory}${name}` : `${directory}${separator}${name}`;
}
