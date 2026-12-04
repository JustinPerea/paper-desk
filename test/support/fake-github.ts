import { createHash } from "node:crypto";

/**
 * An in-memory GitHub for the night pipeline: refs, commits, flat trees and blobs, the contents API, the Git Data API
 * and pull requests, with the status codes the agent's helpers branch on (404 for a missing file or ref, 422 for a
 * ref that exists or a non-fast-forward update). Only the endpoints the agent calls are here.
 */
const APP_LOGIN = "paper-desk[bot]";
const REPO_FULL = "JustinPerea/paper-desk";

type Tree = Map<string, string>;
interface Commit {
  tree: string;
  parents: string[];
  message: string;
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
  private makeCommit(tree: string, parents: string[], message: string): string {
    const sha = sha1(`${tree}${parents.join()}${message}${this.n++}`);
    this.commits.set(sha, { tree, parents, message });
    return sha;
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
    return { number: p.number, title: p.title, body: p.body, state: p.state, merged: p.merged, user: { login: APP_LOGIN }, head: { ref: p.head, sha: this.refs.get(p.head) ?? null, repo }, base: { ref: p.base, repo } };
  }

  /** One API request. Returns the status and the JSON body. */
  handle(method: string, url: string, body: any): { status: number; json?: unknown } {
    const u = new URL(url);
    const prefix = `/repos/${REPO_FULL}`;
    if (!u.pathname.startsWith(prefix)) return { status: 404, json: { message: "Not Found" } };
    const path = decodeURIComponent(u.pathname.slice(prefix.length));
    this.calls.push(`${method} ${path}`);
    const ok = (json: unknown, status = 200) => ({ status, json });
    const notFound = { status: 404, json: { message: "Not Found" } };
    let m: RegExpExecArray | null;

    if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(path)) && method === "GET") {
      const sha = this.refs.get(m[1]!);
      return sha ? ok({ ref: `refs/heads/${m[1]}`, object: { sha } }) : notFound;
    }
    if (path === "/git/refs" && method === "POST") {
      const name = String(body.ref).replace(/^refs\/heads\//, "");
      if (this.refs.has(name)) return { status: 422, json: { message: "Reference already exists" } };
      this.refs.set(name, body.sha);
      return ok({ ref: body.ref, object: { sha: body.sha } }, 201);
    }
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(path))) {
      const name = m[1]!;
      if (!this.refs.has(name)) return { status: 422, json: { message: "Reference does not exist" } };
      if (method === "DELETE") return this.refs.delete(name), { status: 204 };
      if (method === "PATCH") {
        if (!body.force && !this.isAncestor(this.refs.get(name)!, body.sha)) return { status: 422, json: { message: "Update is not a fast forward" } };
        this.refs.set(name, body.sha);
        return ok({ object: { sha: body.sha } });
      }
    }
    if ((m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(path)) && method === "GET") {
      const c = this.commits.get(m[1]!);
      return c ? ok({ sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message }) : notFound;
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
