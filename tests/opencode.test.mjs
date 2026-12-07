// The OpenCode adapter through its public functions. The `herdr` host module is
// the boundary: it is replaced by a stub whose `exec` answers like the CLI.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "agent-sleep-opencode-"));
after(() => rmSync(root, { recursive: true, force: true }));
writeFileSync(join(root, "package.json"), '{"type":"module"}');
copyFileSync(new URL("../mods/agent-sleep/adapters.js", import.meta.url), join(root, "adapters.js"));
mkdirSync(join(root, "node_modules/herdr"), { recursive: true });
writeFileSync(join(root, "node_modules/herdr/package.json"), '{"type":"module","exports":"./index.js"}');
writeFileSync(join(root, "node_modules/herdr/index.js"), `
  export const stub = { exec: async () => { throw new Error("not installed"); } };
  export const exec = (...args) => stub.exec(...args);
  export const home = () => "/home/me";
  export const readTextFile = async () => null;
`);
const adapters = await import(pathToFileURL(join(root, "adapters.js")));
const host = await import(pathToFileURL(join(root, "node_modules/herdr/index.js")));
const opencode = () => adapters.adapterById("opencode");

const ID = "ses_0123456789abEXAMPLEid01234";
// What agent-resume's OpenCode TUI plugin writes on a terminal.
const terminal = (note) => ({
  foreground: { name: "opencode", pid: 4242 },
  labels: note === undefined ? {} : { "agent-resume": typeof note === "string" ? note : JSON.stringify(note) },
});
const noted = { agent: "opencode", session: ID, pid: 4242, args: [], at: 1000 };

test("the session is the one agent-resume noted for this process", async () => {
  assert.deepEqual(await opencode().session(4242, terminal(noted)), { id: ID, startedAt: 1000, status: null });
});

test("no session when the note can't be trusted: the agent stays awake", async () => {
  const untrusted = {
    "no note": undefined,
    "not JSON": "ses_oops",
    "another agent's": { ...noted, agent: "claude" },
    "another process's": { ...noted, pid: 7 },
    "launch flags a resume would drop": { ...noted, args: ["--auto"] },
    "launch flags that couldn't be read": { ...noted, args: undefined, args_unread: true },
    "flags marked unread beside an empty list": { ...noted, args: [], args_unread: true },
    "no record of the launch flags": { ...noted, args: undefined },
    "an id that isn't OpenCode's": { ...noted, session: "ses_x; rm -rf ~" },
    "a UUID": { ...noted, session: "11111111-2222-3333-4444-555555555555" },
  };
  for (const [why, note] of Object.entries(untrusted)) {
    assert.equal(await opencode().session(4242, terminal(note)), null, why);
  }
});

test("each agent takes only its own session ids, and OpenCode resumes by id", () => {
  const uuid = "11111111-2222-3333-4444-555555555555";
  assert.equal(opencode().resume(ID), `opencode --session ${ID}`);
  assert.equal(opencode().owns(ID), true);
  assert.equal(opencode().owns(uuid), false);
  for (const other of ["claude", "codex"]) {
    assert.equal(adapters.adapterById(other).owns(uuid), true, other);
    assert.equal(adapters.adapterById(other).owns(ID), false, other);
  }
  assert.equal(adapters.isSessionId(ID), true);
  assert.equal(adapters.isSessionId(uuid), true);
  assert.equal(adapters.isSessionId("ses_x; rm -rf ~"), false);
  assert.equal(adapters.isSessionId(undefined), false);
});

// Screens captured from OpenCode 2.4.5 (folder names replaced).
const screen = (name) => readFileSync(new URL(`./fixtures/opencode/${name}.txt`, import.meta.url), "utf8");

test("only an empty prompt in a session lets it sleep", () => {
  assert.equal(opencode().hasDraft(screen("session-empty")), false);
  for (const name of [
    "session-draft",
    "session-draft-empty-first-line",
    "session-draft-paste",
    "session-draft-japanese",
    "session-slash-menu",
    "session-shell-mode",
    "home-empty",
    // The box below a dialog looks empty, yet typed text would go to the dialog.
    "dialog-command-palette",
    "dialog-sessions",
  ]) {
    assert.equal(opencode().hasDraft(screen(name)), true, name);
  }
  assert.equal(opencode().hasDraft(""), true, "nothing recognised");
  assert.equal(opencode().hasDraft("$ ls\nREADME.md\n$ "), true, "a shell");
});

test("the right sidebar beside an empty prompt isn't a draft", () => {
  const wide = screen("session-empty").split("\n")
    .map((line) => (line.includes("┃") || line.includes("╹") ? `${line.padEnd(210)}  Context 4%` : line))
    .join("\n");
  assert.equal(opencode().hasDraft(wide), false);
});

// `opencode api get <path>` as the service answers it; `over` replaces one answer.
function service(over = {}) {
  host.stub.exec = async (command, [api, method, path]) => {
    assert.deepEqual([command, api, method], ["opencode", "api", "get"]);
    const kind = path === "/api/session/active" ? "active"
      : path === `/api/experimental/job?sessionID=${ID}&descendants=true` ? "job"
      : ["inbox", "form", "permission"].find((k) => path === `/api/session/${ID}/${k}`);
    assert.ok(kind, path);
    if (kind in over) return over[kind];
    return { code: 0, stdout: JSON.stringify({ data: kind === "active" ? {} : [] }), stderr: "" };
  };
}
const says = (data) => ({ code: 0, stdout: JSON.stringify({ data }), stderr: "" });
const busy = () => opencode().hasBackgroundWork("", 4242, ID);

test("a session with nothing going on in the service isn't busy", async () => {
  service();
  assert.equal(await busy(), false);
  service({ active: says({ ses_someoneElse0123456789abcdef: { type: "running" } }) });
  assert.equal(await busy(), false);
});

test("anything running or waiting in the service keeps the session awake", async () => {
  const cases = {
    "running a turn": { active: says({ [ID]: { type: "running" } }) },
    "a background shell or sub-agent": { job: says([{ kind: "shell", status: "running" }]) },
    "input not delivered yet": { inbox: says([{ type: "user" }]) },
    "a question waiting for an answer": { form: says([{ id: "frm_1" }]) },
    "a permission waiting for an answer": { permission: says([{ id: "per_1" }]) },
  };
  for (const [why, over] of Object.entries(cases)) {
    service(over);
    assert.equal(await busy(), true, why);
  }
});

test("when the service can't tell, the session stays awake", async () => {
  const bad = {
    "the CLI failed": { code: 1, stdout: "", stderr: "no service" },
    "not JSON": { code: 0, stdout: "<html>", stderr: "" },
    "another shape": { code: 0, stdout: '{"error":"x"}', stderr: "" },
  };
  for (const kind of ["active", "job", "inbox", "form", "permission"]) {
    for (const [why, answer] of Object.entries(bad)) {
      service({ [kind]: answer });
      assert.equal(await busy(), true, `${kind}: ${why}`);
    }
  }
  service({ active: says([]) });
  assert.equal(await busy(), true, "active: a list where a map of sessions is expected");
  host.stub.exec = async () => { throw new Error("opencode: not installed"); };
  assert.equal(await busy(), true, "no CLI");
});

test("a layout can limit which agents sleep", () => {
  const running = (app, name) => [{ app }, { foreground: { name, pid: 4242 } }];
  const oc = running("opencode", "opencode");
  const claude = running("claude-code", "claude");
  const pick = (pair, only) => adapters.adapterFor(...pair, only)?.id ?? null;
  assert.equal(pick(oc), "opencode");
  assert.equal(pick(claude), "claude"); // nothing set: every agent, as before
  assert.equal(pick(oc, ["opencode"]), "opencode");
  assert.equal(pick(claude, ["opencode"]), null);
  assert.equal(pick(claude, "opencode"), null, "a malformed setting allows nothing");
  assert.equal(pick(running("opencode", "zsh")), null);
  assert.equal(opencode().isRunning(oc[1]), true);
  assert.equal(opencode().isRunning({ foreground: { name: "zsh" } }), false);
});
