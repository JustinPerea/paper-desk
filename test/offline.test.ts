import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as http2Connect } from "node:http2";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";
import { generateText } from "ai";
import { model } from "../agent/lib/models";
import { hasPython, runPython } from "./support/python";

/**
 * `npm test` runs offline: test/support/offline.ts, loaded by the test script's second `--import`, refuses model
 * calls and every other non-loopback connection, and removes the model keys from the environment. This file never
 * imports that setup, so it checks the guard npm test installed: run without the `--import` and the first test fails.
 * Each refusal is checked by the guard's own error code, with dummy keys set where a provider would otherwise stop
 * before its request for want of a key.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract");
const CODE = "ERR_PAPER_DESK_OFFLINE";

type Installed = {
  setup: string;
  fetch: typeof fetch;
  realFetch: typeof fetch;
  removed: string[];
  modelHosts: readonly string[];
  secretEnv: readonly string[];
};
const guard = (globalThis as unknown as Record<symbol, Installed | undefined>)[Symbol.for("paper-desk.offline")];

function installed(): Installed {
  assert.ok(guard, "the offline guard is not installed: run the tests with npm test");
  return guard;
}

type Blocked = { code: string; host: string; via: string; message: string };

/** The guard's error, found in the error's cause chain, or null. */
function blocked(e: unknown): Blocked | null {
  for (let c = e as { code?: unknown; cause?: unknown } | undefined, i = 0; c && i < 10; c = c.cause as typeof c, i++) {
    if (c.code === CODE) return c as unknown as Blocked;
  }
  return null;
}

async function refusal(fn: () => Promise<unknown>): Promise<Blocked> {
  try {
    await fn();
  } catch (e) {
    const b = blocked(e);
    assert.ok(b, `refused, but not by the offline guard: ${String(e)}`);
    return b;
  }
  assert.fail("the request went through");
}

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("npm test installs the offline guard in every test process, before any test file", () => {
  const g = installed();
  assert.equal(globalThis.fetch, g.fetch);
  assert.equal(g.setup, join(ROOT, "test/support/offline.ts"));
  for (const name of g.secretEnv) assert.equal(process.env[name], undefined, name);
  assert.deepEqual([...g.modelHosts], ["openrouter.ai", "anthropic.com", "ai-gateway.vercel.sh", "openai.com", "chatgpt.com"]);
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.equal(
    pkg.scripts.test,
    "node test/support/require-node.mjs && node --import tsx --import ./test/support/offline.ts --test 'test/**/*.test.ts'",
  );
});

test("fetch to a model host is refused before it connects, for a string, a URL and a Request", async () => {
  installed();
  const urls = [
    "https://openrouter.ai/api/v1/chat/completions",
    "https://api.anthropic.com/v1/messages",
    "https://ai-gateway.vercel.sh/v4/ai/language-model",
    "https://api.openai.com/v1/responses",
  ];
  for (const url of urls) {
    for (const input of [url, new URL(url), new Request(url, { method: "POST", body: "{}" })]) {
      const b = await refusal(() => fetch(input));
      assert.equal(b.via, "fetch");
      assert.equal(b.host, new URL(url).hostname);
      assert.match(b.message, /\(a model host: [a-z.-]+\)$/);
    }
  }
  // any other host too, without naming it a model host
  const other = await refusal(() => fetch("https://export.arxiv.org/api/query"));
  assert.doesNotMatch(other.message, /model host/);
});

test("below fetch, every connection to a host that isn't loopback is refused: Node's fetch, http, https, tls, http2 and undici", async () => {
  const g = installed();
  const own = await refusal(() => g.realFetch("https://openrouter.ai/api/v1/chat/completions"));
  assert.equal(own.via, "socket");
  const https = await refusal(
    () =>
      new Promise((done, fail) => {
        const req = httpsRequest("https://api.anthropic.com/v1/messages", { method: "POST" }, done);
        req.on("error", fail);
        req.end("{}");
      }),
  );
  assert.equal(https.via, "socket");
  assert.equal(https.host, "api.anthropic.com");
  const http = await refusal(
    () =>
      new Promise((done, fail) => {
        const req = httpRequest("http://chatgpt.com/", done);
        req.on("error", fail);
        req.end();
      }),
  );
  assert.equal(http.via, "socket");
  assert.equal(http.host, "chatgpt.com");
  const tls = await refusal(async () => tlsConnect({ host: "openrouter.ai", port: 443, servername: "openrouter.ai" }));
  assert.equal(tls.via, "socket");
  assert.equal(tls.host, "openrouter.ai");
  const h2 = await refusal(
    () =>
      new Promise((_done, fail) => {
        const session = http2Connect("https://api.openai.com");
        session.on("error", fail);
      }),
  );
  assert.equal(h2.via, "socket");
  assert.equal(h2.host, "api.openai.com");
  // OpenRouter's provider downloads through the undici package with its own dispatcher
  const undici = createRequire(import.meta.url)("undici") as { fetch: typeof fetch; Agent: new () => unknown };
  const u = await refusal(() => undici.fetch("https://ai-gateway.vercel.sh/v4/ai", { dispatcher: new undici.Agent() } as RequestInit));
  assert.equal(u.via, "socket");
});

test("a model call through the AI SDK is refused on each provider path: OpenRouter, Anthropic and AI Gateway", async () => {
  installed();
  const keys = { OPENROUTER_API_KEY: "sk-or-dummy", ANTHROPIC_API_KEY: "sk-ant-dummy", AI_GATEWAY_API_KEY: "gw-dummy" };
  await withEnv(keys, async () => {
    const paths = [
      ["openrouter.ai", model("haiku")],
      ["api.anthropic.com", model("haiku", "anthropic")],
      ["ai-gateway.vercel.sh", "anthropic/claude-haiku-5.5"],
    ] as const;
    for (const [host, m] of paths) {
      const b = await refusal(() => generateText({ model: m, prompt: "hi", maxRetries: 0 }));
      assert.equal(b.host, host);
    }
  });
});

test("loopback still works, so local fakes and servers do", async () => {
  installed();
  const server: Server = createServer((_req, res) => res.end("local"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as { port: number };
    for (const host of ["127.0.0.1", "localhost"]) {
      const r = await fetch(`http://${host}:${port}/`);
      assert.equal(await r.text(), "local");
    }
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("a node child inherits the guard and none of the keys", () => {
  installed();
  const code = `
fetch("https://api.anthropic.com/v1/messages").then(
  () => console.log("reached"),
  (e) => console.log(JSON.stringify({ code: e.code, key: "OPENROUTER_API_KEY" in process.env })),
);`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, OPENROUTER_API_KEY: "sk-or-dummy" } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { code: CODE, key: false });
});

test("Python started by a test has no network, nor do the Python children it starts", { skip: !hasPython && "no python3 on this machine" }, () => {
  installed();
  const script = `
import json, os, socket, sys, urllib.request
sys.path.insert(0, sys.argv[1])
from harness import safe_exec
out = {}
def attempt(name, fn):
    try:
        fn()
        out[name] = "reached"
    except Exception as e:
        out[name] = str(e)
attempt("urllib", lambda: urllib.request.urlopen("https://openrouter.ai/api/v1/chat/completions", timeout=5))
attempt("create_connection", lambda: socket.create_connection(("api.anthropic.com", 443), timeout=5))
attempt("getaddrinfo", lambda: socket.getaddrinfo("ai-gateway.vercel.sh", 443))
def raw_ip():
    s = socket.socket()
    try:
        s.connect(("192.0.2.1", 443))
    finally:
        s.close()
attempt("raw_ip", raw_ip)
def udp_sendmsg():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.sendmsg([b"x"], [], 0, ("192.0.2.1", 53))
    finally:
        s.close()
attempt("sendmsg", udp_sendmsg)
attempt("gethostbyaddr", lambda: socket.gethostbyaddr("192.0.2.1"))
attempt("getnameinfo", lambda: socket.getnameinfo(("192.0.2.1", 443), 0))
srv = socket.socket()
srv.bind(("127.0.0.1", 0))
srv.listen(1)
socket.create_connection(srv.getsockname(), timeout=5).close()
srv.close()
out["loopback"] = "ok"
child = "import socket\\ntry:\\n    socket.create_connection(('api.openai.com', 443), timeout=5)\\n    print('reached')\\nexcept Exception as e:\\n    print(e)"
out["grandchild"] = safe_exec.run([sys.executable, "-c", child], capture_output=True, text=True).stdout.strip()
out["keys"] = sorted(k for k in ("OPENROUTER_API_KEY", "ANTHROPIC_API_KEY") if k in os.environ)
print(json.dumps(out))
`;
  const r = runPython(["-c", script, VENDOR]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.match(String(out.urllib), /offline: getaddrinfo to openrouter\.ai refused \(a model host: openrouter\.ai\)/);
  assert.equal(out.create_connection, "offline: getaddrinfo to api.anthropic.com refused (a model host: anthropic.com)");
  assert.equal(out.getaddrinfo, "offline: getaddrinfo to ai-gateway.vercel.sh refused (a model host: ai-gateway.vercel.sh)");
  assert.equal(out.raw_ip, "offline: connect to 192.0.2.1 refused");
  assert.equal(out.sendmsg, "offline: sendmsg to 192.0.2.1 refused");
  assert.equal(out.gethostbyaddr, "offline: gethostbyaddr to 192.0.2.1 refused");
  assert.equal(out.getnameinfo, "offline: getnameinfo to 192.0.2.1 refused");
  assert.equal(out.loopback, "ok");
  assert.equal(out.grandchild, "offline: getaddrinfo to api.openai.com refused (a model host: openai.com)");
  // the keys were removed on the Node side, before the child started
  assert.deepEqual(out.keys, []);
});

test("the Python launcher passes arguments the way python does, for -c, -m and a script", { skip: !hasPython && "no python3 on this machine" }, () => {
  installed();
  const c = runPython(["-c", "import sys, json; print(json.dumps(sys.argv))", "a", "b"]);
  assert.equal(c.status, 0, c.stderr);
  assert.deepEqual(JSON.parse(c.stdout), ["-c", "a", "b"]);
  const m = runPython(["-m", "json.tool", "--compact"], { input: '{ "a": [1, 2] }' });
  assert.equal(m.status, 0, m.stderr);
  assert.equal(m.stdout.trim(), '{"a":[1,2]}');
  const s = runPython([join(ROOT, "test/support/cmex-layout.py")]);
  assert.notEqual(s.status, 0); // ran the script, which needs its two arguments
  assert.match(s.stderr, /IndexError/);
});

test("no test starts Python except through test/support/python.ts, nor a Python child the guard can't reach", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(?:[cm]?[jt]s|py)$/.test(e.name)) files.push(p);
    }
  };
  walk(join(ROOT, "test"));
  // The helper and the guard itself are the only files allowed to name these.
  const allowed = (p: string) => p === join(ROOT, "test/support/python.ts") || p.startsWith(join(ROOT, "test/support/offline-python") + "/");
  assert.ok(files.some(allowed));
  assert.ok(files.includes(join(ROOT, "test/support/cmex-layout.py")), "Python files are scanned too");
  const rules: [string, RegExp][] = [
    // A string that starts with a Python command, bare or by absolute path, alone or followed by arguments.
    ["a Python command", /["'`]\s*(?:\/\S*\/)?python(?:3(?:\.\d+)?)?(?:["'`\s])/],
    ["a Python command from the environment", /process\.env(?:\.PY|\[\s*["'`]PY)/],
    // -I, -E and -S make Python ignore PYTHONPATH, which is how the guard reaches a Python child.
    ["an isolated-mode flag", /["'`]-[IES]["'`]/],
    ["sys.executable with a flag that skips PYTHONPATH", /sys\.executable\s*,\s*["']-[A-Za-z]*[IES]/],
  ];
  // The samples are built from parts, so this file's own text doesn't match.
  const [q, py, flag] = ['"', ["py", "thon"].join(""), (c: string) => `${q}-${c}${q}`];
  const samples: [string, number][] = [
    [`spawnSync(${q}${py}3${q}, [])`, 0],
    [`${q}${py} -c pass${q}`, 0],
    [`\`${py}3.12 x.py\``, 0],
    [`${q}/usr/bin/${py}3${q}`, 0],
    [`'bash -c' ${q} ${py}3 -I x${q}`, 0],
    [`spawnSync(process.env.${"PY"}THON!, [])`, 1],
    [`spawn(process.env[${q}${"PY"}${q}]!)`, 1],
    [`spawnSync(exe, [${flag("I")}, ${flag("B")}, x])`, 2],
    [`[exe, ${flag("E")}]`, 2],
    [`subprocess.run([sys.${"executable"}, ${q}-IB${q}, x])`, 3],
  ];
  for (const [sample, rule] of samples) assert.match(sample, rules[rule]![1], sample);
  assert.doesNotMatch(`from ${q}./support/${py}${q}`, rules[0]![1]);
  assert.doesNotMatch(`[sys.${"executable"}, ${q}-c${q}, code]`, rules[3]![1]);
  const offenders = files
    .filter((p) => !allowed(p))
    .flatMap((p) => rules.filter(([, re]) => re.test(readFileSync(p, "utf8"))).map(([what]) => `${relative(ROOT, p)}: ${what}`));
  assert.deepEqual(offenders, []);
});
