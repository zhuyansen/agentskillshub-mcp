/**
 * smoke.mjs — end-to-end MCP handshake test over stdio.
 *
 * Spawns the real server, speaks JSON-RPC, and asserts:
 *   1. initialize handshake succeeds
 *   2. tools/list returns the 4 tools
 *   3. search_skills returns results
 *   4. audit_skill returns a grade
 *   5. get_skill_install returns install commands
 *   6. pro_search without ASH_PRO_KEY returns the upgrade note
 * Then spawns a second server with a dummy key and the pro_search RPC answered
 * locally (test/mock-pro-rpc.mjs), and asserts how pro_search reports a finished
 * search, one that hit its time limit, and one that hit it with no rows.
 *
 * Exits non-zero on any failure. No test framework — just Node built-ins.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = join(__dirname, "..", "src", "index.mjs");
const MOCK_PRO_RPC = join(__dirname, "mock-pro-rpc.mjs");

const servers = [];

function startServer({ preload, proKey }) {
  const args = preload ? ["--import", preload, SERVER] : [SERVER];
  const env = { ...process.env, ASH_PRO_KEY: proKey || "" };
  const proc = spawn("node", args, { stdio: ["pipe", "pipe", "inherit"], env });
  servers.push(proc);

  let buf = "";
  const pending = new Map();
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout on ${method}`)), 30000);
      pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  const notify = (method, params) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };
  const callTool = async (name, args) => {
    const res = await rpc("tools/call", { name, arguments: args });
    return JSON.parse(res.result.content[0].text);
  };
  const handshake = async () => {
    const init = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "0.0.0" },
    });
    notify("notifications/initialized", {});
    return init;
  };
  return { rpc, callTool, handshake };
}

const stopAll = () => servers.forEach((p) => p.kill());

const assert = (cond, label) => {
  if (!cond) { console.error(`✗ ${label}`); stopAll(); process.exit(1); }
  console.log(`✓ ${label}`);
};

try {
  const free = startServer({});
  const init = await free.handshake();
  assert(init.result?.serverInfo?.name === "agentskillshub", "initialize → serverInfo.name = agentskillshub");

  const list = await free.rpc("tools/list", {});
  const names = (list.result?.tools || []).map((t) => t.name).sort();
  assert(
    JSON.stringify(names) === JSON.stringify(["audit_skill", "get_skill_install", "pro_search", "search_skills"]),
    `tools/list → [${names.join(", ")}]`
  );

  const sData = await free.callTool("search_skills", { query: "postgres", category: "mcp-server", limit: 3 });
  assert(sData.count > 0 && sData.results[0].repo_full_name, `search_skills "postgres" → ${sData.count} results (top: ${sData.results[0]?.repo_full_name})`);
  assert(["safe", "caution", "unsafe", "reject", "unknown"].includes(sData.results[0].security_grade), `  top result has security_grade = ${sData.results[0].security_grade}`);

  const target = sData.results[0].repo_full_name;
  const aData = await free.callTool("audit_skill", { target });
  assert(aData.in_catalog === true && aData.security_grade, `audit_skill ${target} → grade ${aData.security_grade}, verdict present`);

  const iData = await free.callTool("get_skill_install", { repo_full_name: target, runtime: "claude-code" });
  assert(iData.recommended_command?.includes(target), `get_skill_install ${target} → "${iData.recommended_command}"`);
  assert(iData.pre_install_safety?.security_grade, `  pre_install_safety.grade = ${iData.pre_install_safety.security_grade}`);

  const noKey = await free.callTool("pro_search", { query: "sandbox escape" });
  assert(noKey.pro === false && noKey.upgrade, "pro_search without ASH_PRO_KEY → upgrade note");

  const pro = startServer({ preload: MOCK_PRO_RPC, proKey: "smoke-test-key" });
  await pro.handshake();

  const done = await pro.callTool("pro_search", { query: "sandbox escape" });
  assert(done.count === 5 && done.incomplete_results === false && !done.note, "pro_search, search finished → incomplete_results false, no note");

  const part = await pro.callTool("pro_search", { query: '"code review" partial', category: "claude-skill" });
  assert(part.count === 7 && part.incomplete_results === true, "pro_search, hit the time limit → incomplete_results true");
  assert(
    /time limit/.test(part.note) && /min_security/.test(part.note) && /quotes/.test(part.note) && !/set category/.test(part.note),
    `  note names only the unused narrowing steps: "${part.note}"`
  );

  const empty = await pro.callTool("pro_search", { query: "empty", category: "claude-skill", min_security: "safe" });
  assert(empty.error === "search_incomplete" && /time limit/.test(empty.hint), `pro_search, hit it with no rows → search_incomplete: "${empty.hint}"`);

  // The Gemini CLI gallery reads gemini-extension.json from the repo root.
  const { readFileSync } = await import("node:fs");
  const read = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));
  const ext = read("gemini-extension.json");
  const run = ext.mcpServers?.agentskillshub;
  assert(ext.version === read("package.json").version, `gemini-extension.json version matches package.json: ${ext.version}`);
  assert(run?.command === "npx" && run.args?.at(-1) === read("package.json").name, "gemini-extension.json starts the published package");

  console.log("\n✅ all smoke checks passed");
  stopAll();
  process.exit(0);
} catch (err) {
  console.error(`\n✗ ${err.message}`);
  stopAll();
  process.exit(1);
}
