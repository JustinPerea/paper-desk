import { createHash } from "node:crypto";

/**
 * An in-memory GitHub for the night pipeline: refs, commits, flat trees and blobs, the contents API, the Git Data API
 * and pull requests, with the status codes the agent's helpers branch on (404 for a missing file or ref, 422 for a
 * ref that exists or a non-fast-forward update). Only the endpoints the agent calls are here. `refs` keys a branch by
 * its name and a tag as `tags/<name>`.
 */
const APP_LOGIN = "paper-desk[bot]";
const REPO_FULL = "JustinPerea/paper-desk";

type Tree = Map<string, string>;
interface Commit {
  tree: string;
  parents: string[];
  message: string;
  /** ms since the epoch, as the committer date GitHub reports. */
  date: number;
}
interface Pull {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  state: "open" | "closed";
  merged: boolean;
  baseSha: string;
}

const sha1 = (data: string | Uint8Array) => createHash("sha1").update(data).digest("hex");

export class FakeGitHub {
  blobs = new Map<string, Buffer>();
  trees = new Map<string, Tree>();
  commits = new Map<string, Commit>();
  refs = new Map<string, string>();
  pulls = new Map<number, Pull>();
  calls: string[] = [];
  /**
   * Runs before each request, so a test can change the repo between two calls of one step (a ref that vanishes, a
   * second run that gets in first). Returning a response answers the request with it instead of handling it.
   */
  intercept?: (method: string, path: string, body: any) => { status: number; json?: unknown } | void;
  private n = 0;

  constructor(files: Record<string, string | Uint8Array> = {}) {
    const tree: Tree = new Map();
    for (const [path, content] of Object.entries(files)) tree.set(path, this.putBlob(Buffer.from(content)));
    this.refs.set("main", this.makeCommit(this.putTree(tree), [], "initial"));
  }

  putBlob(bytes: Uint8Array): string {
    const sha = sha1(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), Buffer.from(bytes)]));
    this.blobs.set(sha, Buffer.from(bytes));
    return sha;
  }
  private putTree(tree: Tree): string {
    const sha = sha1(JSON.stringify([...tree].sort()));
    this.trees.set(sha, new Map(tree));
    return sha;
  }
  private makeCommit(tree: string, parents: string[], message: string, date = Date.now()): string {
    const sha = sha1(`${tree}${parents.join()}${message}${this.n++}`);
    this.commits.set(sha, { tree, parents, message, date });
    return sha;
  }
  /** Plants the lock ref `night-lock/<date>` on a commit made `ageMs` ago, as a run that died would have left it. */
  plantLock(date: string, ageMs: number): string {
    const sha = this.makeCommit(this.commits.get(this.refs.get("main")!)!.tree, [this.refs.get("main")!], `Lock for the night ${date}`, Date.now() - ageMs);
    this.refs.set(`night-lock/${date}`, sha);
    return sha;
  }
  /** Makes a lock commit whose parent is the ref's current commit, as a heartbeat or takeover would, without moving the ref. */
  childOf(sha: string, message: string, date = Date.now()): string {
    return this.makeCommit(this.commits.get(sha)!.tree, [sha], message, date);
  }
  /** Makes a parentless commit of a tree holding these files, as extract_pdf's upload does. */
  orphanCommit(files: Record<string, string | Uint8Array>, message = "a bundle"): string {
    const tree: Tree = new Map();
    for (const [path, content] of Object.entries(files)) tree.set(path, this.putBlob(Buffer.from(content)));
    return this.makeCommit(this.putTree(tree), [], message);
  }
  /** Names of the lock refs now held. */
  locks(): string[] {
    return [...this.refs.keys()].filter((r) => r.startsWith("night-lock/"));
  }
  /** A branch name or a commit sha to a commit sha. */
  private resolve(ref: string): string | undefined {
    return this.refs.get(ref) ?? (this.commits.has(ref) ? ref : undefined);
  }
  treeAt(ref: string): Tree {
    const sha = this.resolve(ref);
    if (!sha) throw new Error(`no ref ${ref}`);
    return this.trees.get(this.commits.get(sha)!.tree)!;
  }
  fileAt(ref: string, path: string): Buffer | undefined {
    const blob = this.treeAt(ref).get(path);
    return blob ? this.blobs.get(blob) : undefined;
  }
  private isAncestor(ancestor: string, of: string): boolean {
    const seen = [of];
    while (seen.length) {
      const c = seen.pop()!;
      if (c === ancestor) return true;
      seen.push(...(this.commits.get(c)?.parents ?? []));
    }
    return false;
  }
  private commitTree(branch: string, change: (t: Tree) => void, message: string): string {
    const head = this.refs.get(branch)!;
    const tree = new Map(this.treeAt(head));
    change(tree);
    const sha = this.makeCommit(this.putTree(tree), [head], message);
    this.refs.set(branch, sha);
    return sha;
  }
  private pullJson(p: Pull) {
    const repo = { full_name: REPO_FULL };
    const headSha = this.refs.get(p.head) ?? null;
    const before = this.treeAt(p.baseSha);
    const after = headSha ? this.treeAt(headSha) : before;
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f) !== after.get(f));
    return {
      number: p.number,
      title: p.title,
      body: p.body,
      state: p.state,
      merged: p.merged,
      changed_files: changed.length,
      user: { login: APP_LOGIN },
      head: { ref: p.head, sha: headSha, repo },
      base: { ref: p.base, sha: p.baseSha, repo },
    };
  }

  /** One API request. Returns the status and the JSON body. */
  handle(method: string, url: string, body: any): { status: number; json?: unknown } {
    const u = new URL(url);
    const prefix = `/repos/${REPO_FULL}`;
    if (!u.pathname.startsWith(prefix)) return { status: 404, json: { message: "Not Found" } };
    const path = decodeURIComponent(u.pathname.slice(prefix.length));
    this.calls.push(`${method} ${path}`);
    const forced = this.intercept?.(method, path, body);
    if (forced) return forced;
    const ok = (json: unknown, status = 200) => ({ status, json });
    const notFound = { status: 404, json: { message: "Not Found" } };
    let m: RegExpExecArray | null;

    if ((m = /^\/git\/matching-refs\/(.+)$/.exec(path)) && method === "GET") {
      // Every ref whose full name starts with refs/<the given prefix>; GitHub matches by string prefix.
      const full = (key: string) => (key.startsWith("tags/") ? `refs/${key}` : `refs/heads/${key}`);
      return ok(
        [...this.refs]
          .filter(([key]) => full(key).startsWith(`refs/${m![1]}`))
          .map(([key, sha]) => ({ ref: full(key), object: { sha, type: "commit" } })),
      );
    }
    if ((m = /^\/git\/ref\/(heads|tags)\/(.+)$/.exec(path)) && method === "GET") {
      const key = m[1] === "tags" ? `tags/${m[2]}` : m[2]!;
      const sha = this.refs.get(key);
      return sha ? ok({ ref: `refs/${m[1]}/${m[2]}`, object: { sha, type: "commit" } }) : notFound;
    }
    if (path === "/git/refs" && method === "POST") {
      const full = String(body.ref);
      if (!/^refs\/[^/]+\/.+/.test(full)) return { status: 422, json: { message: "Reference name is invalid" } };
      if (!this.commits.has(body.sha)) return { status: 422, json: { message: "Object does not exist" } };
      const name = full.startsWith("refs/tags/") ? `tags/${full.slice("refs/tags/".length)}` : full.replace(/^refs\/heads\//, "");
      if (this.refs.has(name)) return { status: 422, json: { message: "Reference already exists" } };
      this.refs.set(name, body.sha);
      return ok({ ref: body.ref, object: { sha: body.sha } }, 201);
    }
    if ((m = /^\/git\/refs\/(heads|tags)\/(.+)$/.exec(path))) {
      const name = m[1] === "tags" ? `tags/${m[2]}` : m[2]!;
      if (!this.refs.has(name)) return { status: 422, json: { message: "Reference does not exist" } };
      if (method === "DELETE") return this.refs.delete(name), { status: 204 };
      if (method === "PATCH") {
        // GitHub's rule for force:false: the new commit must exist and its parent chain must reach the ref's current commit.
        if (!this.commits.has(body.sha)) return { status: 422, json: { message: "Object does not exist" } };
        if (!body.force && !this.isAncestor(this.refs.get(name)!, body.sha)) return { status: 422, json: { message: "Update is not a fast forward" } };
        this.refs.set(name, body.sha);
        return ok({ object: { sha: body.sha } });
      }
    }
    if ((m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(path)) && method === "GET") {
      const c = this.commits.get(m[1]!);
      return c ? ok({ sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message, committer: { date: new Date(c.date).toISOString() } }) : notFound;
    }
    if (path === "/git/commits" && method === "POST") {
      if (!this.trees.has(body.tree) || body.parents.some((p: string) => !this.commits.has(p))) return { status: 422, json: {} };
      return ok({ sha: this.makeCommit(body.tree, body.parents, body.message) }, 201);
    }
    if (path === "/git/trees" && method === "POST") {
      const tree = new Map(this.trees.get(body.base_tree) ?? []);
      for (const e of body.tree) {
        if (!this.blobs.has(e.sha)) return { status: 422, json: { message: "tree entry names no blob" } };
        tree.set(e.path, e.sha);
      }
      return ok({ sha: this.putTree(tree) }, 201);
    }
    if ((m = /^\/git\/trees\/([0-9a-f]{40})$/.exec(path)) && method === "GET") {
      // Always the recursive listing (?recursive=1), as GitHub gives it: a "tree" entry for each folder, then the files.
      const t = this.trees.get(m[1]!);
      if (!t) return notFound;
      const dirs = new Set<string>();
      for (const p of t.keys()) {
        const parts = p.split("/");
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
      }
      const tree = [
        ...[...dirs].sort().map((d) => ({ path: d, mode: "040000", type: "tree", sha: sha1(`tree ${d}`) })),
        ...[...t].sort().map(([p, sha]) => ({ path: p, mode: "100644", type: "blob", sha, size: this.blobs.get(sha)!.length })),
      ];
      return ok({ sha: m[1], truncated: false, tree });
    }
    if ((m = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(path)) && method === "GET") {
      const b = this.blobs.get(m[1]!);
      return b ? ok({ sha: m[1], size: b.length, encoding: "base64", content: b.toString("base64") }) : notFound;
    }
    if (path === "/git/blobs" && method === "POST") {
      if (body.encoding !== "base64") return { status: 422, json: {} };
      return ok({ sha: this.putBlob(Buffer.from(body.content, "base64")) }, 201);
    }
    if ((m = /^\/contents\/(.+)$/.exec(path))) {
      const file = m[1]!;
      if (method === "GET") {
        const ref = u.searchParams.get("ref") ?? "main";
        if (!this.resolve(ref)) return notFound;
        const tree = this.treeAt(ref);
        const blob = tree.get(file);
        if (blob) {
          const bytes = this.blobs.get(blob)!;
          const small = bytes.length <= 1_000_000;
          return ok({ type: "file", name: file.split("/").pop(), path: file, sha: blob, size: bytes.length, encoding: small ? "base64" : "none", content: small ? bytes.toString("base64") : "" });
        }
        const children = [...tree].filter(([p]) => p.startsWith(`${file}/`));
        if (!children.length) return notFound;
        const names = new Map<string, { name: string; path: string; sha: string; type: string }>();
        for (const [p, sha] of children) {
          const rest = p.slice(file.length + 1);
          const name = rest.split("/")[0]!;
          names.set(name, { name, path: `${file}/${name}`, sha, type: rest.includes("/") ? "dir" : "file" });
        }
        return ok([...names.values()]);
      }
      const branch = body.branch as string;
      if (!this.refs.has(branch)) return notFound;
      const current = this.treeAt(branch).get(file);
      if (method === "PUT") {
        if (current && body.sha !== current) return { status: 409, json: { message: "sha does not match" } };
        if (!current && body.sha) return { status: 422, json: {} };
        const blob = this.putBlob(Buffer.from(body.content, "base64"));
        const sha = this.commitTree(branch, (t) => t.set(file, blob), body.message);
        return ok({ content: { sha: blob }, commit: { sha } }, current ? 200 : 201);
      }
      if (method === "DELETE") {
        if (!current || body.sha !== current) return { status: 409, json: {} };
        return ok({ commit: { sha: this.commitTree(branch, (t) => t.delete(file), body.message) } });
      }
    }
    if (path === "/pulls" && method === "GET") {
      const head = (u.searchParams.get("head") ?? "").split(":")[1];
      return ok([...this.pulls.values()].filter((p) => p.state === "open" && (!head || p.head === head)).map((p) => this.pullJson(p)));
    }
    if (path === "/pulls" && method === "POST") {
      const number = this.pulls.size + 1;
      this.pulls.set(number, { number, title: body.title, body: body.body, head: body.head, base: body.base, state: "open", merged: false, baseSha: this.refs.get(body.base)! });
      return ok({ number }, 201);
    }
    if ((m = /^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path)) && method === "GET") {
      const baseSha = m[1]!;
      const headSha = m[2]!;
      if (!this.commits.has(baseSha) || !this.commits.has(headSha)) return notFound;
      const before = this.treeAt(baseSha);
      const after = this.treeAt(headSha);
      const files = [...new Set([...before.keys(), ...after.keys()])]
        .filter((f) => before.get(f) !== after.get(f))
        .map((filename) => ({
          filename,
          status: !before.has(filename) ? "added" : !after.has(filename) ? "removed" : "modified",
        }));
      const commits: { sha: string }[] = [];
      let cur: string | undefined = headSha;
      while (cur && cur !== baseSha) {
        commits.push({ sha: cur });
        cur = this.commits.get(cur)?.parents[0];
      }
      return ok({ status: commits.length ? "ahead" : "identical", total_commits: commits.length, commits, files });
    }
    if ((m = /^\/pulls\/(\d+)(\/files|\/merge)?$/.exec(path))) {
      const p = this.pulls.get(Number(m[1]));
      if (!p) return notFound;
      if (!m[2] && method === "GET") return ok(this.pullJson(p));
      if (!m[2] && method === "PATCH") {
        if (body.title !== undefined) p.title = body.title;
        if (body.body !== undefined) p.body = body.body;
        return ok(this.pullJson(p));
      }
      if (m[2] === "/files" && method === "GET") {
        const before = this.treeAt(p.baseSha);
        const after = this.treeAt(p.head);
        const changed = [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f) !== after.get(f));
        return ok(changed.map((filename) => ({ filename })));
      }
      if (m[2] === "/merge" && method === "PUT") {
        if (body.sha !== this.refs.get(p.head)) return { status: 409, json: { message: "Head branch was modified" } };
        const tree = this.commits.get(this.refs.get(p.head)!)!.tree;
        const sha = this.makeCommit(tree, [this.refs.get(p.base)!], p.title);
        this.refs.set(p.base, sha);
        p.state = "closed";
        p.merged = true;
        return ok({ merged: true, sha });
      }
    }
    return { status: 404, json: { message: `fake GitHub has no ${method} ${path}` } };
  }
}
