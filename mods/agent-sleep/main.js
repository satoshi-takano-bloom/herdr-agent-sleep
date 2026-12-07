// agent-sleep: idle agents quit to free their memory, and come back with
// their whole conversation in one click.
//
// Every 30 s, an agent that has been done or idle for longer than the delay
// (5 min by default) is asked to quit, after its session id is noted. Its
// terminal stays, on the shell, and this list shows it under "Sleeping".
// Clicking it types the agent's resume command in that shell.
//
// Left awake: agents shown in the window (focused, or any pane of the tab on
// screen), agents shown in another machine's app (agent-sleep.viewed), pinned
// agents, agents with text in their prompt, agents not started from a shell.
// Agents on other machines are put to sleep by their machine's copy: this one
// lists them (read every 30 s) and wakes them.
//
// State lives on the terminal as labels (visible with `hc get`), so it
// survives app restarts and every copy of this mod agrees:
//   agent-sleep=<session id>   agent-sleep.agent=<adapter id>
//   agent-sleep.title=<title>  agent-sleep.since=<ms>
//   agent-sleep.unseen=1       (it had finished while nobody was looking)
//   agent-sleep.state=quitting|waking, agent-sleep.at=<ms>  (in progress)
//   agent-sleep.prompt=<the shell's last line once asleep>
//   agent-sleep.cwd=<the agent's folder>  (for uninstall.sh's saved commands)
//   agent-sleep.waker=<copy id>  (which copy types the resume command)
//   agent-sleep.shell=<pid>      (the shell the agent ran in: the only one read or typed into)
//   agent-sleep.viewed=<ms>      (shown in another machine's app, written by it)
//   agent-sleep.lost=1           (put here by a restart, not by the delay)
// and, on an agent that runs (rewritten only when one of them changes):
//   agent-sleep.live=<session id>  agent-sleep.live-agent=<adapter id>
//   agent-sleep.live-cwd=<folder>  agent-sleep.live-title=<title>
//   agent-sleep.live-shell=<pid>   (the shell it runs in)
// A restart of the computer or of herdr-core kills running agents: a terminal
// back on a new shell with `live` labels is listed as asleep ("lost").
//
// Nothing is typed into a sleeping terminal's shell unless its last line is
// still exactly what it was when the agent fell asleep: text the person typed
// there is never run along with the resume command.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, panes, spaces, machines, focused, theme, run, hc, exec, readTextFile, shared, setShared, notify, nextCommand, layout, props, window } from "herdr";
// Newer than some apps this runs in (0.1.18 has none): a named import would stop the mod loading.
import * as host from "herdr";
import { adapterFor, adapterById, isSessionId } from "./adapters.js";
import { MARK, hasFolders, placeSpaces } from "./folders.js";

const LABEL = "agent-sleep";
const L = {
  session: LABEL,
  agent: `${LABEL}.agent`,
  title: `${LABEL}.title`,
  since: `${LABEL}.since`,
  unseen: `${LABEL}.unseen`,
  state: `${LABEL}.state`,
  at: `${LABEL}.at`,
  prompt: `${LABEL}.prompt`,
  cwd: `${LABEL}.cwd`,
  waker: `${LABEL}.waker`,
  shell: `${LABEL}.shell`,
  lost: `${LABEL}.lost`,
  stayed: `${LABEL}.stayed`, // status_ms when a quit key didn't quit the agent
};
const ALL_LABELS = Object.values(L);
// A running agent's session, kept apart from the sleep labels: clearing those
// (a wake) leaves these, and the next check rewrites them if they changed.
const LV = {
  session: `${LABEL}.live`,
  agent: `${LABEL}.live-agent`,
  cwd: `${LABEL}.live-cwd`,
  title: `${LABEL}.live-title`,
  shell: `${LABEL}.live-shell`,
};
const NO_LIVE = Object.fromEntries(Object.values(LV).map((k) => [k, ""]));
// A terminal title without the agent's spinner or status mark in front.
const cleanTitle = (s) => String(s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

const CHECK_EVERY_MS = 30_000;
// Quits can be slow (an agent's exit hooks): the quit's own wait.
const QUIT_WAIT_S = 60;
// A quit or a wake that hasn't shown its effect after this long failed.
const STEP_TIMEOUT_MS = 2 * 60_000;
// The shell's line is recorded only this soon after the quit: later, the
// person may have typed something there, and a recorded draft would let a
// wake run it.
const PROMPT_WINDOW_MS = 10_000;
// A recorded line is compared whole: a longer one isn't recorded.
const PROMPT_MAX = 1000;
// A run whose `hc` call never answers stops holding the lead after this long.
const TICK_STUCK_MS = 5 * 60_000;
// The leader rewrites its claim at most this often: every write re-renders
// every mod of the app.
const HEARTBEAT_MS = 5_000;
// A terminal looked at outside the layout (a peek, a window) counts as shown
// this long after it last had the keyboard there: those aren't listed anywhere.
const LOOKED_MS = 10 * 60_000;
const DELAYS = [5, 10, 20, 60, 0]; // minutes, 0 = off
const DEFAULT_DELAY = 5;
const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "nu", "pwsh", "elvish", "xonsh"]);
// Only one copy acts (one per layout may exist); the others take over if it
// stops ticking.
const LEADER_KEY = "agent-sleep.leader";
// Every copy announces itself this often: the leader keeps its lead, and each
// window says which terminals it shows.
const PRESENCE_EVERY_MS = 15_000;
const LEADER_STALE_MS = 3 * PRESENCE_EVERY_MS;
const VISIBLE_KEY = "agent-sleep.visible";
// Shared keys stay inside one app: a copy that shows a terminal of another
// machine writes the time on that terminal instead, and that machine's copy
// leaves it awake. A label is rewritten every PRESENCE_EVERY_MS, so it can be
// that old when read: on top of that, clocks may be up to 90 s apart.
const VIEWED = `${LABEL}.viewed`;
const VIEWED_STALE_MS = PRESENCE_EVERY_MS + 90_000;
// A read of other machines' terminals that hasn't finished after this long
// (an unreachable machine) no longer blocks the next one.
const REFRESH_STUCK_MS = 60_000;
// A wake gives up (toast) if the terminal can't be read in this time.
const WAKE_READ_TIMEOUT_MS = 30_000;
const DELAY_KEY = "agent-sleep.delay";
// Wake a sleeping agent when its pane gets the keyboard and keeps it this
// long (passing through tabs doesn't wake them). Shared like the delay; off
// unless the person turns it on.
const FOCUS_WAKE_KEY = "agent-sleep.wake-on-focus";
const FOCUS_WAKE_MS = 1000;
// A wake on focus reads the shell's line twice this far apart right before
// typing: someone starting to type there in between is caught.
const FOCUS_SETTLE_MS = 300;
// Order of the Sleeping list, shared like the delay: by space (grouped like
// the Spaces list: machine, space folder, space), longest asleep first, or
// newest first. "folder", an older order, now reads as "space".
const SORT_KEY = "agent-sleep.sort";
// Groups folded in "by space": a folder's key (`<machine>:<folder id>`) or
// `machine:<name>` ("" this computer) → true. Shared like the order;
// independent of how the spaces list folds them.
const FOLDED_KEY = "agent-sleep.folded";
const SORTS = ["space", "longest", "newest"];
const SORT_LABEL = { space: "by space", longest: "longest", newest: "newest" };
const SORT_TIP = {
  space: "Grouped by machine, folder and space, like the Spaces list (click to change)",
  longest: "Longest asleep first (click to change)",
  newest: "Newest asleep first (click to change)",
};

// Fit (block props `fit: true`): the Agents block and this one take the
// height of their rows, so the Sleeping list sits right under the agents and
// the spare room goes to the block above. Heights mirror the shipped agents mod.
const AGENTS_BLOCK = "agents";
const SELF_BLOCK = "agent-sleep";
const AGENTS_MAX = 520;
const SELF_MAX = 320;
const ROW = 30;
const SUB_ROW = 26;
const GROUP_ROW = 24;
// Left padding added per level under a header, as in the Spaces list.
const STEP = 18;

// `match`: a node id, or a predicate.
function findNode(node, match) {
  const hit = typeof match === "function" ? match : (n) => n.id === match;
  if (node && hit(node)) return node;
  for (const c of node?.children ?? []) {
    const f = findNode(c, hit);
    if (f) return f;
  }
  return null;
}

class LostLead extends Error {}

// Herdr's layout (0.1.19+) draws the agents with its `sheet-side` mod
// (`part: "agents"`): a 30 px heading 6 px down, 30 px group headers 4 px
// apart, 30 px rows, 26 px helpers (none while the layout's Helpers option
// folds them). Its own folds (Idle, a helper list) are in its storage: counted
// open, so the list gets room to spare rather than a scrollbar.
function sheetAgentsHeight() {
  const list = agents();
  if (list.length === 0) return 36 + 48;
  const byPriority = shared("agents.sort") !== "grouped";
  const groups = new Set(list.map((a) => (a.pinned ? "pinned" : byPriority ? a.status ?? "idle" : a.space)));
  const listed = new Set(list.map((a) => a.address));
  const subs = host.layoutOptions?.()?.helpers === "folded" ? 0
    : terminals().filter((t) => t.state === "live" && t.parent && !listed.has(t.address)).length;
  return 36 + groups.size * (ROW + 4) + list.length * ROW + subs * SUB_ROW + 8;
}

function agentsHeight(node) {
  if (node?.content?.mod === "sheet-side") return sheetAgentsHeight();
  const list = agents();
  if (list.length === 0) return 41 + 60;
  const byPriority = (shared("agents.sort") ?? "priority") === "priority";
  const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
  const groups = new Set(list.map((a) => (a.pinned ? "pinned" : byPriority ? rank[a.status] ?? 1 : a.space)));
  const listed = new Set(list.map((a) => a.address));
  const subs = terminals().filter((t) => t.state === "live" && t.parent && !listed.has(t.address)).length;
  return 41 + groups.size * ROW + list.length * ROW + subs * SUB_ROW + 8;
}

// Block props `demo: true`: sample rows, no engine, no actions. Used for the
// preview picture, so it never shows anyone's real work. Each: agent, machine
// (null: this computer), folder, space, title, minutes asleep, unseen.
const DEMO = [
  ["claude", null, "work", "api", "Fix login redirect loop", 12, true],
  ["claude", null, "work", "api", "Add rate limiting", 35, false],
  ["claude", null, "work", "web", "Add dark mode toggle", 47, false],
  ["codex", null, null, "docs", "Write the release notes", 1500, false],
  ["claude", "build-box", null, "infra", "Upgrade Postgres to 17", 190, false],
];
const DEMO_FOLDER = { id: "demo", name: "work", color: "ansi4" };
const DEMO_COLORS = { api: "ansi6", web: "ansi3", docs: "ansi5", infra: "ansi2" };
const isDemo = () => props()?.demo === true;
const demoRows = (now) =>
  DEMO.map(([agent, machine, folder, space, title, minutes, unseen], i) => ({
    address: `demo${i}`,
    labels: {
      [L.session]: "00000000-0000-4000-8000-000000000000",
      [L.agent]: agent,
      [L.title]: title,
      [L.since]: String(now - minutes * 60_000),
      ...(unseen ? { [L.unseen]: "1" } : {}),
      "demo.space": space,
      "demo.machine": machine ?? "",
      "demo.folder": folder ?? "",
    },
  }));

// The sample rows in "by space", shaped as spaceTree() returns them.
function demoTree(list) {
  const sections = [];
  for (const s of list) {
    const m = s.labels["demo.machine"] || null;
    let sec = sections.find((x) => x.m === m);
    if (!sec) sections.push((sec = { m, up: true, rows: [], folders: [], spaces: [] }));
    const name = s.labels["demo.space"];
    const r = { s, at: { space: { id: `demo-${name}`, name, color: DEMO_COLORS[name] }, index: 0 } };
    sec.rows.push(r);
    let into = sec.spaces;
    if (s.labels["demo.folder"]) {
      if (!sec.folders.length) sec.folders.push({ key: ":demo", folder: DEMO_FOLDER, rows: [], spaces: [] });
      sec.folders[0].rows.push(r);
      into = sec.folders[0].spaces;
    }
    let g = into.find((x) => x.space.name === name);
    if (!g) into.push((g = { space: r.at.space, away: null, rows: [] }));
    g.rows.push(r);
  }
  return { headers: true, sections };
}

// What the layout block sets (`agents`, `delay` in minutes, `wakeOnFocus`),
// read with Herdr's `props()`: `init` gets no layout props. A click in the list
// still overrides the last two.
const settings = () => props() ?? {};
const delay = () => {
  const d = shared(DELAY_KEY);
  if (DELAYS.includes(d)) return d;
  const set = settings().delay;
  return DELAYS.includes(set) ? set : DEFAULT_DELAY;
};
const focusWakes = () => {
  const v = shared(FOCUS_WAKE_KEY);
  return typeof v === "boolean" ? v : settings().wakeOnFocus === true;
};

const sortMode = () => {
  if (isDemo()) return "space";
  const s = shared(SORT_KEY);
  return SORTS.includes(s) ? s : "space";
};

// The space a row's terminal belongs to. Labels hold ids local to the
// terminal's machine; the app prefixes remote ones.
function spaceOf(s, sp = spaces()) {
  const machine = machineOf(s.address);
  const tabId = s.labels?.["herdr.tab"];
  const tabKey = machine && tabId ? `${machine}/${tabId}` : tabId;
  const index = sp.findIndex((w) => w.tabs.some((x) => x.id === tabKey));
  const space = sp[index];
  return { space, index, tab: space?.tabs.find((x) => x.id === tabKey) };
}

// The rows as the Spaces list draws its spaces: a section per machine (this
// computer first, then the others by name; headers only once another machine
// is known), in it the folders of the space-folders mod (when the shown layout
// runs it) in that list's order, then the spaces in none; each space holds its
// sleeping agents, in Herdr's space order. A machine that a folder here takes
// in shows in that folder, its name on its spaces. Rows without a space come
// last in their machine's section.
function spaceTree(list) {
  const sp = spaces();
  const rows = list.map((s) => ({ s, at: spaceOf(s, sp) }));
  const wanted = new Set(rows.map((r) => r.at.space?.id).filter(Boolean));
  const { placed, order, host } = hasFolders() ? placeSpaces(sp, panes(), wanted) : { placed: {}, order: [], host: {} };
  const rank = (r) => (r.at.index < 0 ? Infinity : r.at.index);
  rows.sort((a, b) => rank(a) - rank(b));
  const remote = new Set(machines().map((m) => m.name).filter(Boolean));
  const sections = new Map();
  for (const r of rows) {
    const space = r.at.space;
    const own = space ? space.machine ?? null : machineOf(r.s.address);
    if (own) remote.add(own);
    const p = space ? placed[space.id] : null;
    const m = p ? p.machine ?? "" : own && !host[own] ? own : "";
    if (!sections.has(m)) sections.set(m, { m: m || null, rows: [], folders: new Map(), spaces: new Map() });
    const sec = sections.get(m);
    sec.rows.push(r);
    let into = sec.spaces;
    if (p?.folder) {
      if (!sec.folders.has(p.key)) sec.folders.set(p.key, { key: p.key, folder: p.folder, machine: null, rows: [], spaces: new Map() });
      const f = sec.folders.get(p.key);
      f.rows.push(r);
      into = f.spaces;
    }
    const id = space?.id ?? "";
    if (!into.has(id)) into.set(id, { space, away: own && own !== (m || null) ? own : null, rows: [] });
    into.get(id).rows.push(r);
  }
  const headers = [...remote].some((m) => !host[m]);
  const last = (g) => (g.space ? 0 : 1); // rows without a space after the spaces
  const tree = [...sections.values()]
    .sort((a, b) => (a.m === null ? -1 : b.m === null ? 1 : a.m.localeCompare(b.m)))
    .map((sec) => ({
      m: sec.m,
      rows: sec.rows,
      folders: order.filter((k) => sec.folders.has(k)).map((k) => {
        const f = sec.folders.get(k);
        return { ...f, spaces: [...f.spaces.values()].sort((a, b) => last(a) - last(b)) };
      }),
      spaces: [...sec.spaces.values()].sort((a, b) => last(a) - last(b)),
    }));
  return { headers, sections: tree };
}

// Rows without a sleep time yet (falling asleep) count as asleep since now.
function sortRows(list, mode, now) {
  if (mode === "space") return list;
  const since = (s) => Number(s.labels[L.since]) || now;
  const dir = mode === "longest" ? 1 : -1;
  return [...list].sort((a, b) => dir * (since(a) - since(b)));
}

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// { ok: false } when hc itself failed: never read that as "the terminal is gone".
async function getTerminal(address) {
  const r = await hc(["get", address, "--json"]);
  if (r.code !== 0) return { ok: false, t: null };
  try {
    return { ok: true, t: JSON.parse(r.stdout) };
  } catch {
    return { ok: false, t: null };
  }
}

// The shell's last non-empty line, to tell whether anything was typed there.
async function lastLine(address) {
  const r = await hc(["read", address]); // visible screen only
  if (r.code !== 0) return null;
  const lines = r.stdout.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  return lines[lines.length - 1] ?? "";
}

const local = (address) => !String(address).includes("/");
// `vps/t7` → "vps"; null for this machine.
const machineOf = (address) => (local(address) ? null : String(address).split("/")[0]);
// Other machines this app reaches now (`machines()`: offline ones aren't ready).
const readyMachines = () => new Set(machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name));
// Shown lately in a window of another machine's app (both ways: clocks differ).
const viewedElsewhere = (t) => {
  const at = Number(t?.labels?.[VIEWED]);
  return at > 0 && Math.abs(Date.now() - at) < VIEWED_STALE_MS;
};
// A login shell's argv[0] starts with "-" ("-bash", "-zsh").
const basename = (p) => String(p ?? "").split("/").pop().replace(/^-/, "");
const onShell = (t) => SHELLS.has(basename(t?.foreground?.name));
// The agent runs as a child of a shell, which stays when it quits. An agent
// that is the terminal's own program would end the terminal (and its tab).
const underShell = (t) => SHELLS.has(basename(t?.argv?.[0])) && t?.foreground?.pid !== t?.pid;
// Only the shell recorded at sleep time is read or typed into (any shell for
// an agent put to sleep before it was recorded).
const onItsShell = (t) => onShell(t) && (!t?.labels?.[L.shell] || String(t.foreground?.pid) === t.labels[L.shell]);
// `ps -p` exits 1 when no such process, asked on the terminal's machine:
// anything else (an error, a reused pid that runs) counts as still there.
async function shellGone(address, pid) {
  const r = await exec("ps", ["-p", String(pid)], { on: machineOf(address) }).catch(() => null);
  return r?.code === 1;
}

// After a restart (the computer's, or herdr-core's), each terminal runs a new
// shell and the one recorded at sleep time is gone. The new one is taken as
// the agent's when it is the terminal's own program (nothing nested, no `-c`
// script), in the agent's folder, and the recorded one runs no more (asked on
// the terminal's machine). The line check right before typing still applies.
// True when the label now names the terminal's shell.
async function adoptShell(address, t) {
  const was = t?.labels?.[L.shell];
  const fg = t?.foreground;
  if (!was || !onShell(t) || String(fg?.pid) === was) return false;
  if (!(fg?.pid > 0) || fg.pid !== t.pid) return false;
  if ((fg.argv ?? []).some((a, n) => n > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))) return false;
  const cwd = t.labels[L.cwd];
  if (!cwd || fg.cwd !== cwd) return false;
  if (!/^\d+$/.test(was) || !(await shellGone(address, was))) return false;
  if ((await setLabels(address, { [L.shell]: fg.pid })).code !== 0) return false;
  t.labels[L.shell] = String(fg.pid);
  return true;
}

// The command a toast copies: `agent-sleep.copy-<address>` (toast actions
// carry no text, so the session is read again from the terminal's labels).
const COPY = "copy-";
// The first clipboard program that takes the text on its standard input
// (one that fails, wl-copy outside Wayland, lets the next one try).
const CLIP = `for c in "wl-copy" "xclip -selection clipboard" "xsel --clipboard --input" "pbcopy"; do
  command -v \${c%% *} >/dev/null 2>&1 && printf '%s' "$1" | $c 2>/dev/null && exit 0
done; exit 127`;

// Herdr's own launcher: `bash -ic '"$@"; exec "$0" -i' bash claude`.
const LAUNCHER = /^\s*"\$@"\s*(;\s*exec\s+"\$0"(\s+-[a-zA-Z]+)*\s*)?$/;

// The shell the agent runs in, which stays when it quits: its parent, when
// that is a shell with nothing queued after the agent. A `-c` script other
// than Herdr's launcher (`claude; ./deploy.sh`) would run the rest at the
// quit. Null when it can't be told. Commands typed on one line in an
// interactive shell can't be seen.
async function shellOf(pid, t) {
  const r = await exec("ps", ["-o", "ppid=", "-p", String(pid)]).catch(() => null);
  const ppid = Number(r?.stdout?.trim());
  if (!(ppid > 0)) return null;
  let argv = ppid === t.pid ? t.argv : null;
  if (!argv) {
    const raw = await readTextFile(`/proc/${ppid}/cmdline`).catch(() => null);
    argv = raw ? raw.split("\0").filter(Boolean) : null;
  }
  if (!argv?.length || !SHELLS.has(basename(argv[0]))) return null;
  const i = argv.findIndex((a, n) => n > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
  if (i >= 0 && !LAUNCHER.test(String(argv[i + 1] ?? ""))) return null;
  return ppid;
}
const setLabels = (address, pairs) => hc(["label", address, ...Object.entries(pairs).map(([k, v]) => `${k}=${v}`)]);
const clearLabels = (address) => hc(["label", address, ...ALL_LABELS.map((k) => `${k}=`)]);

// Terminal blocks of the shown layout (`content.terminal`), skipping hidden
// nodes and the inactive children of stacks.
function layoutTerminals(node, out = new Set()) {
  if (!node || node.hidden) return out;
  if (node.content?.terminal) out.add(node.content.terminal);
  const kids = node.children ?? [];
  // A stack shows one child: the active one, else the first.
  const shown = node.type === "stack" ? [kids.find((c) => c.id === node.active) ?? kids[0]].filter(Boolean) : kids;
  for (const c of shown) layoutTerminals(c, out);
  return out;
}

// Terminals this window shows: the focused one, the agent an agent block
// shows, every pane of the tab on screen, and terminal blocks of the layout.
const looked = new Map(); // terminal → when it last had the keyboard outside the layout
function shownHere() {
  const f = focused();
  const seen = new Set([f?.terminal, f?.shown, f?.agent].filter(Boolean));
  for (const p of panes()) if (p.tab === f?.tab && p.terminal) seen.add(p.terminal);
  const blocks = layoutTerminals(layout());
  for (const t of blocks) seen.add(t);
  // A peek or a window: kept as shown for a while after it loses the keyboard.
  const now = Date.now();
  if (f?.terminal && !f.pane && !blocks.has(f.terminal)) looked.set(f.terminal, now);
  else if (f?.terminal && f.pane) looked.delete(f.terminal);
  for (const [t, at] of looked) {
    if (now - at < LOOKED_MS) seen.add(t);
    else looked.delete(t);
  }
  return seen;
}

// Terminals the person can see in any window of this app: this one's, plus
// what the other copies announced lately (shared is app-wide; focus isn't).
function visibleTerminals() {
  const seen = shownHere();
  const now = Date.now();
  for (const v of Object.values(shared(VISIBLE_KEY) ?? {})) {
    if (now - (v?.at ?? 0) < LEADER_STALE_MS) for (const a of v.terms ?? []) seen.add(a);
  }
  return seen;
}

export default class AgentSleep extends View {
  init(_props, cx) {
    this.id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.busy = new Set(); // addresses being acted on, claimed before any await
    this.running = false; // one tick at a time
    this.folded = false;
    this.seeing = new Set(); // unseen marks being cleared
    this.waking = new Map(); // rows clicked → when, shown as waking before any label is written
    this.viewed = new Map(); // other machines' terminals shown here → last VIEWED write
    this.wakeSeen = new Map(); // `${address}@${at}` → when this copy first saw that wake
    this.remote = []; // other machines' sleeping agents, read by refreshRemote()
    this.refreshing = 0; // when the running read started, 0 = none
    this.remoteGen = 0; // a read whose generation is no longer this one is dropped
    this.viewedKey = null; // other machines' terminals shown here, last synced
    this.labelling = new Map(); // address → its label task under way ({ at })
    this.failedView = new Map(); // address → when writing its VIEWED label last failed
    this.remoteBy = new Map(); // machine → its sleeping agents, from the last read
    this.reading = new Map(); // machine → its read under way ({ at })
    // The focused terminal at the last render, and the focus change waiting
    // to wake it. The first one seen (at start, a reload) never wakes.
    this.focusSeen = undefined;
    this.focusBased = false; // a terminal was seen focused once
    this.focusGen = 0;
    this.toldQuiet = new Set(); // addresses whose quiet wake failure was toasted once
    this.runGen = 0; // the tick under way; a stuck one is replaced after TICK_STUCK_MS
    this.tickAt = 0;
    this.quitWatch = new Set(); // seen quitting by this copy: the prompt window starts at the shell
    this.preQuit = new Map(); // the agent's last screen line before its quit
    this.handed = new Map(); // address → resume command a "replaced" toast handed over
    this.live = new Map(); // running agent's address → { pid, agent, cwd, shell } (no `hc get` each check)
    if (isDemo()) return;
    // A toast's click: copy that sleeping agent's resume command.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c.startsWith(COPY)) await this.copyCommand(c.slice(COPY.length));
        cx.notify();
      }
    });
    cx.timer.every(CHECK_EVERY_MS, (cx) => this.tick(cx));
    cx.timer.every(CHECK_EVERY_MS, (cx) => this.refreshRemote(cx));
    cx.timer.every(PRESENCE_EVERY_MS, (cx) => {
      this.presence(true, cx);
      this.rebaseFocus();
    });
    this.presence(true, cx);
    this.tick(cx);
    this.refreshRemote(cx);
  }

  // Announce what this window shows (on change, and every PRESENCE_EVERY_MS
  // so it doesn't go stale), drop stale entries, and keep the lead alive.
  presence(periodic = false, cx = null) {
    const terms = [...shownHere()].sort();
    const all = shared(VISIBLE_KEY) ?? {};
    const mine = all[this.id];
    const now = Date.now();
    if (periodic || !mine || mine.terms.join() !== terms.join()) {
      const next = { [this.id]: { at: now, terms } };
      for (const [id, v] of Object.entries(all)) if (id !== this.id && now - (v?.at ?? 0) < LEADER_STALE_MS) next[id] = v;
      setShared(VISIBLE_KEY, next);
    }
    const stuck = this.running && now - this.tickAt >= TICK_STUCK_MS;
    if (periodic && !stuck && shared(LEADER_KEY)?.id === this.id) setShared(LEADER_KEY, { id: this.id, at: now });
    if (cx) this.syncViewed(cx, terms, periodic);
  }

  // Other machines' terminals shown here: write the time on each when it
  // shows up and then every PRESENCE_EVERY_MS, for that machine's copy; once
  // no window of this app shows one any more, remove it. Spawned, never
  // awaited in render: when render sees the shown set change, or on the
  // timer. Each terminal
  // gets its own task, and a machine that isn't reachable is left alone: a
  // call that hangs there must not stop the others' labels from refreshing.
  syncViewed(cx, terms, periodic) {
    const want = terms.filter((a) => !local(a));
    const key = want.join("\n");
    if (!periodic && key === this.viewedKey) return;
    const up = readyMachines();
    const shown = new Set(want);
    // Anything held back (a machine not ready yet, a task still running) is
    // tried again at the next render, not only at the next timer tick.
    let done = true;
    for (const [a, at] of [...this.viewed]) {
      if (shown.has(a)) continue;
      if (!up.has(machineOf(a)) || !this.labelJob(cx, a, () => this.unview(a, at))) done = false;
    }
    const now = Date.now();
    for (const a of shown) {
      if (!up.has(machineOf(a))) {
        done = false;
        continue;
      }
      // Every timer tick rewrites (a label is then at most PRESENCE_EVERY_MS
      // old, as VIEWED_STALE_MS assumes); render only writes new ones.
      if (!periodic && this.viewed.has(a)) continue;
      // A write that failed is retried by the timer, not by every render.
      if (!periodic && now - (this.failedView.get(a) ?? 0) < PRESENCE_EVERY_MS) continue;
      const started = this.labelJob(cx, a, async () => {
        if ((await hc(["label", a, `${VIEWED}=${now}`])).code === 0) {
          this.viewed.set(a, now);
          this.failedView.delete(a);
        } else this.failedView.set(a, now);
      });
      if (!started) done = false;
    }
    this.viewedKey = done ? key : null;
  }

  // One label task per terminal at a time; one still running after
  // REFRESH_STUCK_MS no longer blocks the next. False when held back.
  labelJob(cx, address, job) {
    const running = this.labelling.get(address);
    if (running && Date.now() - running.at < REFRESH_STUCK_MS) return false;
    const mine = { at: Date.now() };
    this.labelling.set(address, mine);
    cx.spawn(async () => {
      try {
        await job();
      } catch (e) {
        console.log(`agent-sleep: ${e?.message ?? e}`);
      } finally {
        if (this.labelling.get(address) === mine) this.labelling.delete(address);
      }
    });
    return true;
  }

  // Kept when another window of this app still shows it (that copy removes
  // it later), or when the label is no longer this copy's write: another
  // machine's app shows it too.
  // `closing`: this copy is going away, so what its window shows no longer counts.
  async unview(address, at, closing = false) {
    this.viewed.delete(address);
    const now = Date.now();
    const others = Object.entries(shared(VISIBLE_KEY) ?? {}).filter(([id, v]) => id !== this.id && now - (v?.at ?? 0) < LEADER_STALE_MS);
    if (others.some(([, v]) => (v.terms ?? []).includes(address))) return;
    const { ok, t } = await getTerminal(address);
    if (!ok || t?.labels?.[VIEWED] !== String(at)) return;
    // Shown here again meanwhile (a quick tab switch): the write that showing
    // asked for was held back by this task, so make it now instead.
    if (!closing && shownHere().has(address)) {
      const now = Date.now();
      if ((await hc(["label", address, `${VIEWED}=${now}`])).code === 0) this.viewed.set(address, now);
      return;
    }
    await hc(["label", address, `${VIEWED}=`]);
    // Shown again during the clear: the write that asked for was held back
    // by this task, so make it now.
    if (!closing && shownHere().has(address)) {
      const now = Date.now();
      if ((await hc(["label", address, `${VIEWED}=${now}`])).code === 0) this.viewed.set(address, now);
    }
  }

  // A wake's `at` comes from the clock of the machine that clicked: time it
  // from when this copy first saw it instead.
  wakeAge(address, at) {
    const now = Date.now();
    for (const [k, seen] of this.wakeSeen) if (now - seen > 2 * STEP_TIMEOUT_MS) this.wakeSeen.delete(k);
    const key = `${address}@${at}`;
    if (!this.wakeSeen.has(key)) this.wakeSeen.set(key, now);
    return now - this.wakeSeen.get(key);
  }

  // Other machines' terminals come without labels in terminals(): read those
  // not running an agent with `hc get`. Their machine's copy puts them to
  // sleep and settles them; this one only lists and wakes them. Machines are
  // read side by side and each one's rows show as soon as it answers. One
  // that isn't reachable is skipped, and so is one whose earlier read hasn't
  // answered yet; once that read passes REFRESH_STUCK_MS, at the next pass
  // (ready, but not responding), its rows
  // go (they couldn't be woken) and a new read is started.
  refreshRemote(cx) {
    if (this.refreshing && Date.now() - this.refreshing < REFRESH_STUCK_MS) return;
    const gen = ++this.remoteGen;
    this.refreshing = Date.now();
    cx.spawn(async (cx) => {
      try {
        const awake = new Set(agents().map((a) => a.address));
        const up = readyMachines();
        const byMachine = new Map();
        for (const t of terminals()) {
          if (t.state !== "live" || local(t.address) || awake.has(t.address)) continue;
          const m = machineOf(t.address);
          if (!up.has(m)) continue;
          if (!byMachine.has(m)) byMachine.set(m, []);
          byMachine.get(m).push(t.address);
        }
        const now = Date.now();
        for (const m of [...this.remoteBy.keys()]) {
          const pending = this.reading.get(m);
          const stuck = pending && now - pending.at >= REFRESH_STUCK_MS;
          if (stuck || !up.has(m) || (!byMachine.has(m) && !pending)) this.remoteBy.delete(m);
        }
        // Still being read by an earlier pass: leave it to that one, unless
        // that read is stuck; then a new one replaces it (its late answer is
        // dropped by the generation, its clean-up by the `mine` check).
        for (const [m, pending] of this.reading) if (now - pending.at < REFRESH_STUCK_MS) byMachine.delete(m);
        this.publishRemote(gen);
        cx.notify();
        await Promise.all([...byMachine].map(async ([m, addresses]) => {
          const mine = { at: Date.now() };
          this.reading.set(m, mine);
          try {
            const found = await this.readMachine(addresses);
            if (gen !== this.remoteGen) return; // a later read took over
            this.remoteBy.set(m, found);
            this.publishRemote(gen);
            cx.notify();
          } catch (e) {
            console.log(`agent-sleep: ${e?.message ?? e}`);
          } finally {
            if (this.reading.get(m) === mine) this.reading.delete(m);
          }
        }));
      } catch (e) {
        console.log(`agent-sleep: ${e?.message ?? e}`);
      } finally {
        if (gen === this.remoteGen) this.refreshing = 0;
      }
      cx.notify();
    });
  }

  // One machine's sleeping agents, from `hc get` of each of its terminals.
  async readMachine(addresses) {
    const found = [];
    for (const address of addresses) {
      const { ok, t } = await getTerminal(address);
      if (!ok || t?.state !== "live" || !t.labels?.[L.session]) continue;
      // Running again (woken, its machine's copy not done settling yet): awake.
      if (adapterById(t.labels[L.agent])?.isRunning(t)) continue;
      const labels = { ...t.labels };
      // Its machine's copy ends a failed wake; when that copy isn't running,
      // a wake started here would stay "waking…" for good.
      const at = Number(labels[L.at]);
      if (labels[L.state] === "waking" && at > 0 && this.wakeAge(address, at) > STEP_TIMEOUT_MS) {
        // Read again: another window may have started a new wake meanwhile.
        const again = await getTerminal(address);
        if (!again.ok || again.t?.labels?.[L.state] !== "waking" || Number(again.t.labels[L.at]) !== at) {
          if (again.ok && again.t?.labels?.[L.session]) found.push({ address, labels: { ...again.t.labels } });
          continue;
        }
        if ((await setLabels(address, { [L.state]: "", [L.at]: "", [L.waker]: "" })).code === 0) {
          for (const k of [L.state, L.at, L.waker]) delete labels[k];
        }
      }
      found.push({ address, labels });
    }
    return found;
  }

  // Only the latest read shows: an older one still answering is dropped.
  publishRemote(gen) {
    if (gen !== this.remoteGen) return false;
    this.remote = [...this.remoteBy.values()].flat();
    return true;
  }

  // A read under way may have seen it before: its result must not come back.
  dropRemote(address) {
    for (const [m, rows] of this.remoteBy) this.remoteBy.set(m, rows.filter((r) => r.address !== address));
    this.remote = this.remote.filter((r) => r.address !== address);
    this.remoteGen++;
    this.refreshing = 0;
  }

  // Leaving (pane closed, app quit): hand the lead over at once instead of
  // making the next copy wait for it to go stale.
  async close() {
    if (shared(LEADER_KEY)?.id === this.id) setShared(LEADER_KEY, null);
    const mine = [...this.viewed];
    const now = Date.now();
    const all = {};
    for (const [id, v] of Object.entries(shared(VISIBLE_KEY) ?? {})) {
      if (id !== this.id && now - (v?.at ?? 0) < LEADER_STALE_MS) all[id] = v;
    }
    setShared(VISIBLE_KEY, Object.keys(all).length ? all : null);
    // Best effort: close() gets a short time on quit. All at once; a label
    // left behind expires after VIEWED_STALE_MS anyway.
    const up = readyMachines();
    await Promise.allSettled(mine.filter(([a]) => up.has(machineOf(a))).map(([a, at]) => this.unview(a, at, true)));
  }

  // A click shows "waking…" until the agent runs, for STEP_TIMEOUT_MS at
  // most: a call stuck on another machine must not leave the row unclickable.
  wakingHere(address) {
    const at = this.waking.get(address);
    return at !== undefined && Date.now() - at < STEP_TIMEOUT_MS;
  }

  claim(address) {
    if (this.busy.has(address)) return false;
    this.busy.add(address);
    return true;
  }

  // Labelled terminals, whatever their state.
  labelled() {
    return terminals().filter((t) => t.state === "live" && local(t.address) && t.labels?.[L.session]);
  }

  // The list: asleep or waking, with a well-formed session id only.
  sleeping() {
    if (isDemo()) return demoRows(Date.now());
    // Each agent shows in exactly one list. In agents() means awake (a
    // sleeping one, back on its shell, reports no status): a quitting agent
    // joins this list the moment it leaves that one ("falling asleep…"), and
    // a waking one leaves it the moment it's back there.
    // An agent there that the labels' adapter doesn't recognise is awake too
    // (settle() hands its session over).
    const awake = new Set(agents().map((a) => a.address));
    // Another machine's rows are a snapshot: gone with the machine.
    const ready = readyMachines();
    return [...this.labelled(), ...this.remote].filter((t) => {
      if (!adapterById(t.labels[L.agent])?.owns(t.labels[L.session])) return false;
      if (!local(t.address) && !ready.has(machineOf(t.address))) return false;
      return !awake.has(t.address);
    });
  }

  lead() {
    const l = shared(LEADER_KEY);
    const now = Date.now();
    if (l && l.id !== this.id && now - l.at < LEADER_STALE_MS) return false;
    setShared(LEADER_KEY, { id: this.id, at: now });
    return true;
  }

  // Keep the lead during a long run, so no other copy starts acting too. If
  // another copy took over meanwhile (this run stalled), stop: never take it back.
  heartbeat() {
    const l = shared(LEADER_KEY);
    if (l && l.id !== this.id) throw new LostLead();
    if (Date.now() - (l?.at ?? 0) >= HEARTBEAT_MS) setShared(LEADER_KEY, { id: this.id, at: Date.now() });
  }

  tick(cx) {
    if ((this.running && Date.now() - this.tickAt < TICK_STUCK_MS) || !this.lead()) return;
    this.running = true;
    this.tickAt = Date.now();
    const gen = ++this.runGen;
    cx.spawn(async (cx) => {
      try {
        await this.settle(cx);
        await this.recoverLive(cx);
        await this.trackLive();
        if (delay() > 0) await this.sleepIdle(cx);
      } catch (e) {
        if (!(e instanceof LostLead)) console.log(`agent-sleep: ${e?.message ?? e}`);
      } finally {
        if (gen === this.runGen) this.running = false;
      }
      cx.notify();
    });
  }

  // Bring labelled terminals in line with what they run now. Labels are read
  // fresh from `hc get`, never from the list taken when the loop started.
  async settle(cx) {
    for (const s of this.labelled()) {
      this.heartbeat();
      if (!this.claim(s.address)) continue;
      try {
        const { ok, t } = await getTerminal(s.address);
        if (!ok || !t || t.state !== "live") continue; // gone terminals leave terminals() by themselves
        const labels = t.labels ?? {};
        const sessionId = labels[L.session];
        if (!sessionId) continue;
        if (!isSessionId(sessionId)) {
          await clearLabels(s.address); // not ours, or tampered with
          continue;
        }
        const adapter = adapterById(labels[L.agent]);
        if (!adapter) continue; // an agent this version doesn't know: leave it alone
        if (!adapter.owns(sessionId)) {
          await clearLabels(s.address); // another agent's id: tampered with
          continue;
        }
        const state = labels[L.state];
        // `at` is written with `state` in one label call: missing or garbage
        // means tampered with, so count it as timed out.
        const at = Number(labels[L.at]) > 0 ? Number(labels[L.at]) : 0;
        const age = !at ? Infinity : state === "waking" ? this.wakeAge(s.address, at) : Date.now() - at;

        if (state === "quitting") {
          if (onItsShell(t)) {
            // Watched quitting here: the prompt window starts now, at the shell.
            const from = this.quitWatch.delete(s.address) ? Date.now() : at;
            await this.finishSleep(cx, s.address, at, from);
          } else if (age <= STEP_TIMEOUT_MS) this.quitWatch.add(s.address);
          else {
            this.quitWatch.delete(s.address);
            // Still the agent: it never quit. Something else: it did, and the
            // person started another program; keep the session.
            if (adapter.isRunning(t)) {
              // The same conversation: it never quit. Another one: it did,
              // then the person started a new agent there.
              const running = await adapter.session(t.foreground.pid, t);
              if (running?.id !== sessionId) this.replaced(s.address, adapter, sessionId);
              await clearLabels(s.address);
              // A label, so a reload or another window doesn't press the key again.
              if (adapter.quitKeys && running?.id === sessionId) await setLabels(s.address, { [L.stayed]: t.status_ms });
            } else await this.finishSleep(cx, s.address, at);
          }
        } else if (adapter.isRunning(t)) {
          const running = await adapter.session(t.foreground.pid, t);
          if (!running) {
            // Starting up, or stuck before its session exists (a trust
            // question). Time that from the first time it's seen running.
            if (!at) {
              await setLabels(s.address, { [L.at]: Date.now() });
            } else if (age > STEP_TIMEOUT_MS) {
              if (state !== "waking") this.replaced(s.address, adapter, sessionId);
              await clearLabels(s.address);
            }
            continue;
          }
          if (running.id !== sessionId) this.replaced(s.address, adapter, sessionId); // a new conversation there
          await clearLabels(s.address); // woken, by click or by hand
        } else if (!onShell(t) && agents().some((a) => a.address === s.address)) {
          // An agent the labels' adapter doesn't recognise runs there: timed
          // like one starting up, then its session is handed to the person.
          if (!at) await setLabels(s.address, { [L.at]: Date.now() });
          else if (age > STEP_TIMEOUT_MS) {
            this.replaced(s.address, adapter, sessionId);
            await clearLabels(s.address);
          }
        } else if (state === "waking" && age > STEP_TIMEOUT_MS) {
          await setLabels(s.address, { [L.state]: "", [L.at]: "", [L.waker]: "" }); // resume failed: asleep again
        } else if (state !== "waking" && labels[L.at]) {
          await setLabels(s.address, { [L.at]: "" }); // was seen running, back on the shell
        } else if (state !== "waking" && !labels[L.prompt] && onItsShell(t)) {
          // Not settled the first time: retry, but only shortly after the quit.
          await this.recordPrompt(cx, s.address, Number(labels[L.since] ?? 0));
        }
      } finally {
        this.busy.delete(s.address);
      }
    }
  }

  // A session id is about to leave the labels for good: hand it to the person.
  // Note each running agent's session on its terminal (`live` labels), so a
  // restart that kills it doesn't lose it. The pid is kept between checks:
  // agents() doesn't give it, and `hc get` is only needed for a new agent (or
  // a new process there). Labels are written only when something changed: a
  // new agent, `/clear` or `/resume` (a new session id), a new title.
  async trackLive() {
    const byAddress = new Map(terminals().filter((t) => local(t.address)).map((t) => [t.address, t]));
    const running = new Set();
    for (const a of agents()) {
      if (!local(a.address)) continue;
      const labels = byAddress.get(a.address)?.labels ?? {};
      if (labels[L.session]) continue; // falling asleep or waking: settle()'s
      running.add(a.address);
      this.heartbeat();
      if (!this.claim(a.address)) continue;
      try {
        let c = this.live.get(a.address);
        let session = c ? await adapterById(c.agent)?.session(c.pid) : null;
        if (!session) {
          // New here, or another process: find it again.
          const { ok, t } = await getTerminal(a.address);
          if (!ok || !t || !underShell(t)) continue;
          const adapter = adapterFor(a, t, settings().agents);
          if (!adapter || adapter.live === false) continue;
          session = await adapter.session(t.foreground.pid, t);
          if (!session) continue; // starting up: next check
          c = { pid: t.foreground.pid, agent: adapter.id, cwd: t.foreground.cwd ?? "", shell: await shellOf(t.foreground.pid, t) };
          this.live.set(a.address, c);
        }
        // No shell to come back to (its terminal's own program, a script):
        // nothing a restart could hand back.
        if (!c.shell || !adapterById(c.agent)?.owns(session.id)) continue;
        const title = cleanTitle(a.title);
        const want = {
          [LV.session]: session.id,
          [LV.agent]: c.agent,
          [LV.cwd]: c.cwd,
          [LV.shell]: c.shell,
          ...(title ? { [LV.title]: title } : {}),
        };
        if (Object.entries(want).some(([k, v]) => String(labels[k] ?? "") !== String(v))) await setLabels(a.address, want);
      } finally {
        this.busy.delete(a.address);
      }
    }
    for (const address of [...this.live.keys()]) if (!running.has(address)) this.live.delete(address);
  }

  // Terminals with `live` labels whose agent no longer runs. Back on the
  // same shell: the person quit it (or it crashed there), labels dropped. On
  // a new shell while the recorded one runs no more: a restart killed it, so
  // it joins Sleeping, flagged `lost`. Anything else (another program, a
  // shell started inside): left for a later check.
  async recoverLive(cx) {
    const awake = new Set(agents().map((a) => a.address));
    const marked = terminals().filter((t) => t.state === "live" && local(t.address) && t.labels?.[LV.session] && !t.labels?.[L.session]);
    for (const m of marked) {
      if (awake.has(m.address)) continue;
      this.heartbeat();
      if (!this.claim(m.address)) continue;
      try {
        const { ok, t } = await getTerminal(m.address);
        if (!ok || !t || t.state !== "live") continue;
        const labels = t.labels ?? {};
        const sessionId = labels[LV.session];
        const adapter = adapterById(labels[LV.agent]);
        if (!sessionId || labels[L.session]) continue;
        if (!adapter?.owns(sessionId)) {
          await setLabels(m.address, NO_LIVE); // not ours, or tampered with
          continue;
        }
        if (adapter.isRunning(t) || !onShell(t)) continue; // starting up, or another program
        const fg = t.foreground;
        const was = labels[LV.shell];
        if (String(fg?.pid) === was) {
          await setLabels(m.address, NO_LIVE); // quit on purpose: not ours to keep
          continue;
        }
        if (!/^\d+$/.test(String(was)) || !(await shellGone(m.address, was))) continue;
        // The terminal's own new shell, in the agent's folder: it becomes the
        // one a wake types into. Otherwise the old pid stays and a wake falls
        // back to the toast (adoptShell may still take it then).
        const own = fg?.pid > 0 && fg.pid === t.pid && !(fg.argv ?? []).some((x, n) => n > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(x))
          && Boolean(labels[LV.cwd]) && fg.cwd === labels[LV.cwd];
        const now = Date.now();
        const written = await setLabels(m.address, {
          [L.session]: sessionId,
          [L.agent]: adapter.id,
          ...(labels[LV.title] ? { [L.title]: labels[LV.title] } : {}),
          [L.cwd]: labels[LV.cwd] ?? "",
          [L.shell]: own ? fg.pid : was,
          [L.since]: now,
          [L.lost]: "1",
        });
        if (written.code !== 0) continue; // live labels kept: tried again next check
        await setLabels(m.address, NO_LIVE);
        notify({
          title: "Agent stopped by a restart",
          body: `${labels[LV.title] || m.address} is in Sleeping: click it to resume.`,
          level: "info",
        });
        // A new shell nobody has typed in yet: its line is the prompt.
        if (own) await this.recordPrompt(cx, m.address, now);
      } finally {
        this.busy.delete(m.address);
      }
    }
  }

  // The labels are about to go: the command goes in the toast itself, and a
  // click copies it (copyCommand rereads labels that are gone by then).
  replaced(address, adapter, sessionId) {
    const cmd = adapter.resume(sessionId);
    this.handed.set(address, cmd);
    notify({
      title: "Sleeping agent replaced",
      body: `Another agent runs in ${address}. The earlier one: ${cmd} (click to copy)`,
      level: "info",
      action: { name: `${LABEL}.${COPY}${address}` },
    });
  }

  // Copies a sleeping agent's resume command (a toast's click). Read again
  // from its labels, else the one a replaced toast handed over; the session
  // id is UUID-checked before it goes anywhere.
  async copyCommand(address) {
    let cmd = this.handed.get(address) ?? null;
    const { ok, t } = await getTerminal(address);
    const sid = ok ? t?.labels?.[L.session] : null;
    const adapter = ok ? adapterById(t?.labels?.[L.agent]) : null;
    if (adapter?.owns(sid)) cmd = adapter.resume(sid);
    if (!cmd) {
      notify({ title: "Nothing to copy", body: `${address} has no sleeping agent any more.`, level: "info" });
      return;
    }
    const r = await exec("sh", ["-c", CLIP, "sh", cmd]).catch(() => null);
    if (r?.code === 0) notify({ title: "Command copied", body: cmd, level: "success", timeout: 3000 });
    else notify({ title: "Couldn't copy it", body: `No clipboard program (wl-copy, xclip, xsel, pbcopy). Run: ${cmd}`, level: "warning" });
  }

  async sleepIdle(cx) {
    const wait = delay() * 60_000;
    for (const a of agents()) {
      this.heartbeat();
      if (a.status !== "done" && a.status !== "idle") continue;
      if (a.pinned || !local(a.address) || visibleTerminals().has(a.address)) continue;
      if (!this.claim(a.address)) continue;
      try {
        await this.tryToSleep(cx, a.address, wait);
      } finally {
        this.busy.delete(a.address);
      }
    }
  }

  // Every check is made again right before the quit is typed: the person may
  // have come back while earlier agents were handled.
  async tryToSleep(cx, address, wait) {
    const stillOk = async () => {
      const a = agents().find((x) => x.address === address);
      if (!a || a.pinned || visibleTerminals().has(address)) return null;
      if (a.status !== "done" && a.status !== "idle") return null;
      const { ok, t } = await getTerminal(address);
      if (!ok || !t || t.state !== "live" || t.labels?.[L.session] || viewedElsewhere(t)) return null;
      const st = t.status?.state;
      if (st !== "done" && st !== "idle") return null;
      if (!t.status_ms || Date.now() - t.status_ms < wait) return null;
      // A quit key that didn't quit isn't pressed again until the agent has
      // worked again: whatever took it must not get a second one (in OpenCode's
      // session list a second ctrl+d deletes).
      if (t.labels?.[L.stayed] === String(t.status_ms)) return null;
      if (!underShell(t)) return null;
      const adapter = adapterFor(a, t, settings().agents);
      return adapter ? { a, t, adapter, st } : null;
    };

    const first = await stillOk();
    if (!first) return;
    const { t, adapter } = first;
    const pid = t.foreground.pid;
    const session = await adapter.session(pid, t);
    if (!session || !adapter.owns(session.id)) return;
    if (session.startedAt && Date.now() - session.startedAt < wait) return;
    // The agent's own word, when it gives one: anything but idle means work runs.
    if (session.status && session.status !== "idle") return;

    // The visible screen only (`--lines 0`): reading history can scroll a
    // full-screen program.
    const screen = await hc(["read", address]);
    if (screen.code !== 0 || adapter.hasDraft(screen.stdout)) return;
    if (await adapter.hasBackgroundWork(screen.stdout, pid, session.id)) return;
    const shell = await shellOf(pid, t);
    if (!shell) return;
    const last = await stillOk();
    if (!last || last.t.foreground?.pid !== pid) return;
    // The same process may have switched conversations meanwhile, and a draft
    // may have been typed while the checks above ran: look once more.
    if ((await adapter.session(pid, last.t))?.id !== session.id) return;
    const again = await hc(["read", address]);
    if (again.code !== 0 || adapter.hasDraft(again.stdout)) return;

    // Labels first: if the quit is slow or the app reloads, settle() finishes
    // the job and the session id is never lost.
    const title = cleanTitle(last.t.title);
    this.live.delete(address);
    const written = await setLabels(address, {
      ...NO_LIVE, // asleep now: the sleep labels hold its session
      [L.session]: session.id,
      [L.agent]: adapter.id,
      [L.state]: "quitting",
      [L.at]: Date.now(),
      ...(title ? { [L.title]: title } : {}),
      [L.cwd]: last.t.foreground?.cwd ?? "", // empty removes an older one
      [L.shell]: shell,
      // Herdr's "done": finished while nobody was looking. Keep that news.
      ...(last.a.status === "done" ? { [L.unseen]: "1" } : {}),
    });
    if (written.code !== 0) return; // no record of the session: don't quit
    // The agent's last line: a "prompt" still showing it is the quit, not the shell.
    const shown = screen.stdout.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
    this.preQuit.set(address, shown[shown.length - 1] ?? "");
    // `--if idle` refuses if the agent started working since the last check.
    // An agent Herdr marks "done" isn't "idle" to herdr-core, so the guard
    // only applies to idle ones; done ones rely on the checks above, as do
    // agents left with keys (`hc keys` has no such guard).
    const send = adapter.quitKeys
      ? await hc(["keys", address, ...adapter.quitKeys])
      : await hc(["send", ...(last.st === "idle" ? ["--if", "idle"] : []), address, adapter.quit]);
    if (send.code !== 0) {
      // Refused, or failed after typing: keep `quitting` and let settle()
      // decide. Still the same session after 2 min → labels dropped; quit →
      // asleep. The session id is never lost either way.
      return;
    }

    for (let i = 0; i < QUIT_WAIT_S; i++) {
      await cx.sleep(1000);
      const { ok, t: now } = await getTerminal(address);
      if (ok && onItsShell(now)) {
        await this.finishSleep(cx, address, Date.now());
        return;
      }
    }
    // Still running: settle() retries, or drops the labels after STEP_TIMEOUT_MS.
  }

  // Nothing is typed here: the shell's line is the person's. The resume
  // command is in the row's tooltip and in `hc get` (labels).
  // `from`: when the prompt window starts (the shell seen in front, or the quit).
  async finishSleep(cx, address, quitAt, from = quitAt) {
    await setLabels(address, { [L.state]: "", [L.at]: "", [L.since]: quitAt || Date.now() });
    await this.recordPrompt(cx, address, from);
  }

  // The shell draws its prompt a moment after the agent quits (after its rc
  // files): record the last line only once three reads half a second apart
  // agree, and it isn't the agent's own last line from before the quit.
  // Only within PROMPT_WINDOW_MS of the quit, and never while the terminal is
  // on screen (the person could be typing there).
  async recordPrompt(cx, address, quitAt) {
    // Shown in another machine's app counts too: the label is read fresh.
    const fresh = async () => {
      if (!(quitAt > 0 && Date.now() - quitAt < PROMPT_WINDOW_MS) || visibleTerminals().has(address)) return false;
      const { ok, t } = await getTerminal(address);
      return ok && !viewedElsewhere(t) && onItsShell(t);
    };
    if (!(await fresh())) return;
    const agentLine = this.preQuit.get(address);
    let before = await lastLine(address), same = 0;
    for (let i = 0; i < 10; i++) {
      await cx.sleep(500);
      const now = await lastLine(address);
      if (!(await fresh())) return;
      same = now !== null && now === before ? same + 1 : 0;
      before = now;
      if (same >= 2 && now !== agentLine && now.length <= PROMPT_MAX) {
        this.preQuit.delete(address);
        await setLabels(address, { [L.prompt]: now });
        return;
      }
    }
    // Never settled: no prompt recorded, so a wake points to the command instead.
  }

  // `quiet`: a wake on focus, which the person didn't ask for by name: when it
  // can't go ahead, no toast (the shell is theirs to use).
  wake(s, cx, { quiet = false } = {}) {
    if (isDemo()) return;
    const sessionId = s.labels[L.session];
    const adapter = adapterById(s.labels[L.agent]);
    if (!adapter?.owns(sessionId) || s.labels[L.state] || this.wakingHere(s.address)) return; // quitting or waking
    const cmd = adapter.resume(sessionId);
    // Show it at once: the row says "waking…" and its tab comes up from the
    // click on. Text typed there before the command is caught by the line
    // check right before typing (it falls back to the toast).
    this.waking.set(s.address, Date.now());
    if (!quiet) {
      // The focus this moves is the click's: not a second, quiet wake.
      this.focusSeen = s.address;
      this.focusBased = true;
      this.focusGen++;
      run("pane.focus", { terminal: s.address });
    }
    cx.notify();
    // Quiet: nothing when the person is using the terminal (its line changed,
    // a program in front, busy); a failure they can't see, once per terminal.
    const byHand = (why, theirs = false) => {
      if (quiet && (theirs || this.toldQuiet.has(s.address))) return;
      if (quiet) this.toldQuiet.add(s.address);
      else run("pane.focus", { terminal: s.address });
      notify({
        title: "Wake it by hand",
        body: `${why} Run: ${cmd} (click to copy)`,
        level: "warning",
        action: { name: `${LABEL}.${COPY}${s.address}` },
      });
    };
    cx.spawn(async (cx) => {
      // A check may be handling this terminal right now: wait for it (a few
      // seconds at most) rather than drop the click.
      let claimed = false;
      for (let i = 0; i < 50 && !(claimed = this.claim(s.address)); i++) await cx.sleep(200);
      if (!claimed) {
        this.waking.delete(s.address);
        cx.notify();
        return byHand(`${s.address} is busy right now.`, true);
      }
      let sent = false;
      try {
        // Another machine may stop answering: don't wait on it for good.
        // Nothing has been written yet, so giving up here is safe.
        const { ok, t } = await Promise.race([
          getTerminal(s.address),
          cx.sleep(WAKE_READ_TIMEOUT_MS).then(() => ({ ok: false, t: null })),
        ]);
        if (!ok || !t) return byHand(`Couldn't read ${s.address}.`);
        if (t.labels?.[L.session] !== sessionId) return; // changed since the click: nothing to wake
        if (t.labels?.[L.state]) return; // already waking (a second click)
        const expected = t.labels?.[L.prompt];
        if (!onItsShell(t)) await adoptShell(s.address, t);
        if (!onItsShell(t)) return byHand(`${s.address} isn't on its shell.`, true);
        if (!expected) return byHand("Its shell line wasn't recorded.");
        if ((await setLabels(s.address, { [L.state]: "waking", [L.at]: Date.now(), [L.waker]: this.id })).code !== 0) {
          return byHand("Couldn't mark it as waking.");
        }
        // Another window may have clicked too: only the last writer types.
        // Read back after a moment, so both writes have landed.
        const mine = async () => {
          const r = await getTerminal(s.address);
          const l = r.t?.labels ?? {};
          return r.ok && l[L.waker] === this.id && l[L.state] === "waking" && l[L.session] === sessionId;
        };
        await cx.sleep(300);
        if (!(await mine())) return;
        // Last look right before typing: the line must be exactly as it was.
        // On focus the person may be about to type there: look twice.
        let same = (await lastLine(s.address)) === expected;
        if (same && quiet) {
          await cx.sleep(FOCUS_SETTLE_MS);
          same = (await lastLine(s.address)) === expected && focused()?.terminal === s.address;
        }
        if (!same) {
          await setLabels(s.address, { [L.state]: "", [L.at]: "", [L.waker]: "" });
          return byHand("The shell's line has changed: clear it first.", true);
        }
        if (!(await mine())) return;
        if ((await hc(["send", s.address, cmd])).code !== 0) {
          await setLabels(s.address, { [L.state]: "", [L.at]: "", [L.waker]: "" });
          return byHand("Typing the command failed.");
        }
        sent = true;
        await setLabels(s.address, { [L.unseen]: "" });
      } finally {
        this.busy.delete(s.address);
        // Sent: keep "waking…" until the agent runs (no flicker back to "z").
        if (!sent) this.waking.delete(s.address);
        cx.notify();
      }
      // Drop the labels as soon as the agent runs, instead of at the next
      // check: the row leaves Sleeping when the agent shows up again.
      if (sent) {
        try {
          await this.awaitAwake(cx, s.address, adapter, sessionId);
        } finally {
          this.waking.delete(s.address);
          // Another machine's row: read its labels again rather than wait 30 s.
          if (!local(s.address)) this.refreshRemote(cx);
          cx.notify();
        }
      }
    });
  }

  async awaitAwake(cx, address, adapter, sessionId) {
    for (let i = 0; i < 120; i++) {
      await cx.sleep(250);
      const { ok, t } = await getTerminal(address);
      if (!ok || !t || t.labels?.[L.session] !== sessionId || t.labels?.[L.state] !== "waking") return;
      if (!adapter.isRunning(t)) continue;
      // Its session file is on its machine: that machine's copy drops the
      // labels. Drop the row's snapshot now, or it shows asleep until the refresh.
      if (!local(address)) {
        this.dropRemote(address);
        return;
      }
      const running = await adapter.session(t.foreground.pid, t);
      if (running?.id !== sessionId) continue; // not started yet, or settle() will handle it
      if (!this.claim(address)) return;
      try {
        await clearLabels(address);
      } finally {
        this.busy.delete(address);
      }
      cx.notify();
      return;
    }
  }

  // A sleeping agent whose pane gets the keyboard, and keeps it for
  // FOCUS_WAKE_MS, wakes as a click on its row would, but quietly. Only a
  // change of focus counts: not the pane focused when this copy starts.
  // Only a pane's own terminal counts: not a peek, a window or a layout
  // terminal block (no pane: looking, not asking), nor a pane showing another
  // terminal in its place.
  focusTarget() {
    const f = focused();
    return f?.pane && !f.shown ? f.terminal ?? null : null;
  }

  // The first terminal seen (at start, after a reload) is where the person
  // already was: it never wakes, even when focus comes back after a render.
  wakeOnFocus(list, cx) {
    const now = this.focusTarget();
    if (now === this.focusSeen) return;
    const first = !this.focusBased;
    this.focusSeen = now;
    if (now) this.focusBased = true;
    const gen = ++this.focusGen;
    if (first || !now || !focusWakes() || !list.some((s) => s.address === now)) return;
    cx.spawn(async (cx) => {
      await cx.sleep(FOCUS_WAKE_MS);
      if (gen !== this.focusGen || this.focusTarget() !== now || window()?.active === false || !focusWakes()) return;
      const s = this.sleeping().find((x) => x.address === now);
      if (s && !s.labels[L.state]) this.wake(s, cx, { quiet: true });
    });
  }

  // A hidden copy doesn't render, so it misses focus changes: on the timer, a
  // focus render didn't see becomes the new starting point, never a wake.
  rebaseFocus() {
    const now = this.focusTarget();
    if (now !== this.focusSeen) {
      this.focusSeen = now;
      if (now) this.focusBased = true;
      this.focusGen++;
    }
  }

  // Showing a sleeping terminal on screen counts as looking at its result.
  markSeen(list, cx) {
    const shown = visibleTerminals();
    const s = list.find((x) => shown.has(x.address) && x.labels[L.unseen] === "1");
    if (!s || this.seeing.has(s.address)) return;
    this.seeing.add(s.address);
    cx.spawn(async () => {
      try {
        const r = await hc(["label", s.address, `${L.unseen}=`]);
        // Another machine's row is a snapshot until the next refresh.
        if (r.code === 0 && !local(s.address)) delete s.labels[L.unseen];
      } finally {
        this.seeing.delete(s.address);
      }
    });
  }

  fit(count, extra = 0) {
    if (props()?.fit !== true) return;
    const root = layout();
    const agentsNode = findNode(root, (n) => n.id === AGENTS_BLOCK || n.content?.mod === "agents"
      || (n.content?.mod === "sheet-side" && n.content?.props?.part === "agents"));
    const selfNode = findNode(root, (n) => n.id === SELF_BLOCK || n.content?.mod === SELF_BLOCK);
    if (!agentsNode?.id || !selfNode?.id) return;
    const want = [
      [agentsNode, Math.min(agentsHeight(agentsNode), AGENTS_MAX)],
      // One row for the empty list's line; none under folded groups only.
      [selfNode, Math.min(ROW + Math.max(count, extra ? 0 : 1) * ROW + extra + 12, SELF_MAX)],
    ];
    // Each size is asked for once: a resize re-renders every mod.
    this.fitted ??= {};
    for (const [node, px] of want) {
      if (node.size?.px === px || this.fitted[node.id] === px) continue;
      this.fitted[node.id] = px;
      run("layout.resize", { id: node.id, px });
    }
  }

  cycleSort() {
    if (isDemo()) return;
    setShared(SORT_KEY, SORTS[(SORTS.indexOf(sortMode()) + 1) % SORTS.length]);
  }

  toggleFocusWake() {
    if (isDemo()) return;
    setShared(FOCUS_WAKE_KEY, !focusWakes());
  }

  cycleDelay() {
    if (isDemo()) return;
    setShared(DELAY_KEY, DELAYS[(DELAYS.indexOf(delay()) + 1) % DELAYS.length]);
  }

  // In "by space", a row sits under its space's header (`depth` levels in,
  // `bare`: no space name) and its machine is in the headers.
  row(t, s, now, at = spaceOf(s), { depth = 0, bare = false, tree = false } = {}) {
    const adapter = adapterById(s.labels[L.agent]);
    const machine = tree ? null : machineOf(s.address);
    const { space, tab } = at;
    const title = s.labels[L.title] || tab?.name || s.address;
    const since = Number(s.labels[L.since]);
    const unseen = s.labels[L.unseen] === "1";
    const waking = s.labels[L.state] === "waking" || this.wakingHere(s.address);
    const falling = s.labels[L.state] === "quitting";
    const status = waking ? "waking…" : falling ? "falling asleep…" : null;
    return h_flex()
      .id(`sleep-${s.address}`)
      .px(8)
      .pl(8 + depth * STEP)
      .h(30)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(9)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .tooltip(waking ? "Waking up…" : falling ? "Falling asleep…" : `${s.labels[L.lost] === "1" ? "Stopped by a restart. " : ""}${unseen ? "Finished, not seen yet. " : ""}Wake: ${adapter.resume(s.labels[L.session])}`)
      .on_click((_e, cx) => this.wake(s, cx))
      .child(image(adapter.icon).w(16).h(16).flex_none().opacity(0.45))
      .child(bare
        ? div().flex_1().min_w(0).truncate().text_color(unseen ? t.foreground : t.muted).child(title)
        : h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(120).truncate().text_color(unseen ? t.foreground : t.muted).child(s.labels["demo.space"] ?? space?.name ?? ""))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${title}`)))
      .when(Boolean(machine), (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(machine)))
      .when(Boolean(status), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(status)))
      .when(!status && since > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - since))))
      .child(unseen
        ? div().size(7).mx(3).flex_none().rounded(4).bg(t.done)
        : div().flex_none().text_size(10.5).font_semibold().text_color(t.dim).child("z"));
  }

  toggleGroup(key) {
    if (isDemo()) return;
    const folded = { ...(shared(FOLDED_KEY) ?? {}) };
    // Folders deleted from this computer's list go (ids are never reused);
    // other machines' stay, as one may only be offline.
    // Only against a list that is there: a missing one isn't an empty one.
    const mine = shared("space-folders")?.[""]?.list;
    if (Array.isArray(mine)) {
      const local = new Set(mine.map((f) => `:${f.id}`));
      for (const k of Object.keys(folded)) if (k.startsWith(":") && !local.has(k)) delete folded[k];
    }
    if (folded[key]) delete folded[key];
    else folded[key] = true;
    setShared(FOLDED_KEY, Object.keys(folded).length ? folded : null);
  }

  // A machine's header in "by space", as the Spaces list draws it: its icon,
  // "This computer" or its name, a dot green while reachable, how many of its
  // agents sleep. A click folds it; folded, it still shows when one of them
  // finished unseen.
  machineHead(t, sec, folded) {
    const key = `machine:${sec.m ?? ""}`;
    const up = sec.up ?? (!sec.m || readyMachines().has(sec.m));
    const unseen = folded && sec.rows.some((r) => r.s.labels[L.unseen] === "1");
    return h_flex()
      .id(`sleep-${key}`)
      .px(8)
      .h(GROUP_ROW)
      .flex_none()
      .gap(7)
      .items_center()
      .rounded(6)
      .text_size(11)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_click(() => this.toggleGroup(key))
      .child(svg(`mods/workspace-chrome/${sec.m ? "server" : "monitor"}.svg`).size(13).flex_none())
      .child(div().flex_1().min_w(0).truncate().child(sec.m ?? "This computer"))
      .when(unseen, (el) => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .child(div().flex_none().child(String(sec.rows.length)))
      .child(div().size(6).rounded(3).flex_none().bg(up ? t.ansi2 : t.dim))
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10).flex_none());
  }

  // A space folder's header: its tile and name, how many of its agents sleep.
  // A click folds it; folded, it still shows when one of them finished unseen.
  groupHead(t, g, folded, depth = 0) {
    const f = g.folder;
    const unseen = folded && g.rows.some((r) => r.s.labels[L.unseen] === "1");
    return h_flex()
      .id(`sleep-group-${g.key}`)
      .px(8)
      .pl(8 + depth * STEP)
      .h(GROUP_ROW)
      .flex_none()
      .gap(7)
      .items_center()
      .rounded(6)
      .text_size(11)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_click(() => this.toggleGroup(g.key))
      .child(div().size(10).flex_none().rounded(3).bg(f.color ? MARK[f.color] ?? f.color : t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(f.name))
      .when(unseen, (el) => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .child(div().flex_none().child(String(g.rows.length)))
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10).flex_none().text_color(t.dim));
  }

  // A space's header: its avatar in the color the Spaces list gives it, its
  // name, the machine it is on when no header above says it. A click opens it.
  spaceHead(t, g, depth) {
    const w = g.space;
    const color = w.color ?? (shared("space.colors") ?? {})[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : MARK[color] ?? t[color] ?? t.dim;
    return h_flex()
      .id(`sleep-space-${w.id}`)
      .px(8)
      .pl(8 + depth * STEP)
      .h(GROUP_ROW)
      .flex_none()
      .gap(7)
      .items_center()
      .rounded(6)
      .text_size(11.5)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .tooltip("Open this space")
      .on_click(() => { if (!isDemo()) run("space.select", { id: w.id }); })
      .child(h_flex().size(14).flex_none().rounded(4).bg(fill).items_center().justify_center()
        .text_size(8.5).font_bold().text_color("#ffffff").child([...w.name][0]?.toUpperCase() ?? "?"))
      .child(div().flex_1().min_w(0).truncate().text_color(w.active ? t.foreground : t.muted).child(w.name))
      .when(Boolean(g.away), (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(g.away)));
  }

  // "by space": the headers and rows, folded groups closed. `count` rows and
  // `heads` headers, for fit().
  treeRows(t, tree, folded, now) {
    const out = [];
    let count = 0, heads = 0;
    const space = (g, depth) => {
      if (g.space) {
        out.push(this.spaceHead(t, g, depth));
        heads++;
      }
      for (const r of g.rows) {
        out.push(this.row(t, r.s, now, r.at, { depth: g.space ? depth + 1 : depth, bare: Boolean(g.space), tree: true }));
        count++;
      }
    };
    for (const sec of tree.sections) {
      const shut = tree.headers && Boolean(folded[`machine:${sec.m ?? ""}`]);
      if (tree.headers) {
        out.push(this.machineHead(t, sec, shut));
        heads++;
      }
      if (shut) continue;
      for (const f of sec.folders) {
        const closed = Boolean(folded[f.key]);
        out.push(this.groupHead(t, f, closed));
        heads++;
        if (!closed) for (const g of f.spaces) space(g, 1);
      }
      for (const g of sec.spaces) space(g, 0);
    }
    return { out, count, heads };
  }

  render(cx) {
    const t = theme();
    const now = Date.now();
    const sort = sortMode();
    const list = sortRows(this.sleeping(), sort, now);
    const folded = isDemo() ? {} : shared(FOLDED_KEY) ?? {};
    const tree = sort === "space" ? this.treeRows(t, isDemo() ? demoTree(list) : spaceTree(list), folded, now) : null;
    if (!isDemo()) {
      this.presence(false, cx);
      this.markSeen(list, cx);
      this.wakeOnFocus(list, cx);
      this.fit(tree ? tree.count : list.length, tree ? tree.heads * GROUP_ROW : 0);
    }
    const d = delay();
    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .text_size(13)
      .child(
        h_flex()
          .id("sleep-header")
          .px(16)
          .min_h(30)
          .pt(8)
          .flex_wrap() // a narrow sidebar: the switches go to a second line
          .flex_none()
          .gap(6)
          .items_center()
          .text_size(11)
          .font_medium()
          .child(div().id("sleep-fold").cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => { this.folded = !this.folded; cx.notify(); })
            .child("Sleeping"))
          .child(div().text_color(t.dim).child(String(list.length)))
          .child(div().flex_1())
          .child(div().id("sleep-sort").px(5).rounded(4).cursor_pointer().text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(SORT_TIP[sort])
            .on_click(() => this.cycleSort())
            .child(SORT_LABEL[sort]))
          .child(div().id("sleep-focus").px(5).rounded(4).cursor_pointer()
            .text_color(focusWakes() ? t.foreground : t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(focusWakes()
              ? "Focusing a sleeping agent's pane wakes it (click to turn off)"
              : "Wake a sleeping agent when its pane gets focus (click to turn on)")
            .on_click(() => this.toggleFocusWake())
            .child(focusWakes() ? "wake on focus" : "wake on click"))
          .child(div().id("sleep-delay").px(5).rounded(4).cursor_pointer().text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Sleep idle agents after… (click to change)")
            .on_click(() => this.cycleDelay())
            .child(d > 0 ? `after ${d}m` : "off")),
      )
      .when(!this.folded, (el) => el.child(
        v_flex().id("sleep-list").flex_1().min_h(0).px(8).overflow_y_scrollbar()
          .children(tree ? tree.out : list.map((s) => this.row(t, s, now)))
          .when(list.length === 0, (el) => el.child(div().px(8).text_size(12).text_color(t.dim)
            .child(d > 0 ? `Idle agents sleep after ${d} min.` : "Sleep is off."))),
      ));
  }
}
