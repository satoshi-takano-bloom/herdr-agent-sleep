// How to put one kind of agent to sleep and wake it up again.
//
// An adapter answers four questions for the agent it handles:
//   - matches(agent, terminal): is this terminal running that agent?
//   - session(pid, terminal):   which session is that process on? (id + start time)
//   - owns(id):                 is this the shape of its session ids?
//   - hasDraft(screen):         is there unsent text in its prompt?
//   - quit or quitKeys:         what to type, or which keys to press, to leave.
//   - resume(id):               what command brings it back.
//                               (uninstall.sh mirrors resume, the foreground name and the
//                               session lookup in Python: keep both in step.)
//
// To support another agent, add an adapter here. Mark it `experimental: true`
// until it has been tried for real.

import { exec, home, readTextFile } from "herdr";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_RE = new RegExp(`^${UUID}$`);
// Session ids end up in a command typed into a shell: only well-formed ones
// pass, each agent's own shape (`owns` below).
const isUuid = (id) => typeof id === "string" && UUID_RE.test(id);
const isOpenCodeId = (id) => typeof id === "string" && /^ses_[0-9A-Za-z]{20,40}$/.test(id);
export const isSessionId = (id) => ADAPTERS.some((a) => a.owns(id));

// A draft is any text in the prompt: after the marker on its line, and, when
// the prompt sits in a box, on the lines below it up to the box's border (a
// multi-line draft can start with an empty line). No marker found: count it
// as a draft, so nobody's typing is ever thrown away.
function draftAfter(marker, border = null) {
  return (screen) => {
    const lines = screen.split("\n");
    let at = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trimStart().startsWith(marker)) {
        at = i;
        break;
      }
    }
    if (at < 0) return true;
    if (lines[at].trimStart().slice(marker.length).trim() !== "") return true;
    if (!border) return false;
    for (let i = at + 1; i < lines.length; i++) {
      const l = lines[i].trim();
      if (l.startsWith(border)) return false;
      if (l !== "") return true;
    }
    return true; // no border below: can't tell where the prompt ends
  };
}

// Work that keeps running while Claude's prompt is idle, which quitting would
// kill: background shells and tasks, shown in the footer below the prompt box
// ("1 shell", "2 tasks"), running sub-agents (a "◯ <type>  <description>" row
// there), and shell processes Claude started. The footer's "← N agents" is
// left out: it also counts sub-agents that already finished. (Claude also
// reports "working" while a background sub-agent runs, so those are normally
// skipped before this check.)
async function claudeBackgroundWork(screen, pid) {
  const lines = screen.split("\n");
  let border = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim().startsWith("─")) {
      border = i;
      break;
    }
  }
  const footer = lines.slice(border + 1).join(" ");
  if (/\b\d+\s+(background\s+)?(shells?|bash(es)?|tasks?|loops?|jobs?)\b/i.test(footer)) return true;
  if (lines.slice(border + 1).some((l) => /^\s*◯\s+\S/.test(l))) return true;
  const r = await exec("pgrep", ["-l", "-P", String(pid)]).catch(() => null);
  if (!r) return true; // can't tell: stay awake
  // pgrep exits 1 when there are no children.
  if (r.code !== 0) return r.code !== 1;
  return r.stdout.split("\n").some((l) => /\s(bash|sh|zsh|fish|dash)$/.test(l.trim()));
}

// OpenCode's prompt is a box of "┃" lines closed by "╹▀▀▀". From the bottom:
// "<agent> · <model>", a blank line, then the input with its padding. Only that
// exact empty shape counts as no draft: not typed text, not the home screen's
// placeholder, not shell mode ("Shell"), and not a dialog opened over it (the
// box below still looks empty, but the dialog's header ends with "esc").
function openCodeHasDraft(screen) {
  const lines = screen.split("\n").map((l) => l.trimEnd());
  if (lines.some((l) => /\S\s{3,}esc$/.test(l))) return true;
  let end = lines.length - 1;
  while (end >= 0 && !/^\s*╹▀/.test(lines[end])) end--;
  if (end < 0) return true;
  const left = lines[end].indexOf("╹");
  // The box's width: what a sidebar shows to its right isn't the prompt.
  const width = lines[end].slice(left + 1).match(/^▀*/)[0].length;
  const box = [];
  for (let i = end - 1; i >= 0 && lines[i].indexOf("┃") === left && !lines[i].slice(0, left).trim(); i--) {
    box.push(lines[i].slice(left + 1, left + 1 + width).trim());
  }
  if (box.length < 4 || !box[0].includes(" · ")) return true;
  return box.slice(1).some((l) => l !== "");
}

// What the shared service says about a session. Quitting the TUI wouldn't kill
// its work, but it would then run unseen. Anything listed, any error and any
// unexpected answer mean "may be working": stay awake.
async function openCodeBusy(_screen, _pid, id) {
  const ask = async (path) => {
    const r = await exec("opencode", ["api", "get", path], { timeout: 10_000 });
    return r.code === 0 ? JSON.parse(r.stdout).data : null;
  };
  try {
    const active = await ask("/api/session/active");
    if (!active || typeof active !== "object" || Array.isArray(active) || id in active) return true;
    for (const path of [
      `/api/experimental/job?sessionID=${id}&descendants=true`, // background shells and sub-agents
      `/api/session/${id}/inbox`, // input not delivered yet
      `/api/session/${id}/form`, // questions waiting for an answer
      `/api/session/${id}/permission`,
    ]) {
      const waiting = await ask(path);
      if (!Array.isArray(waiting) || waiting.length > 0) return true;
    }
    return false;
  } catch {
    return true;
  }
}

export const ADAPTERS = [
  {
    id: "claude",
    name: "Claude Code",
    icon: "icons/claude.svg",
    experimental: false,
    matches: (agent, terminal) => agent.app === "claude-code" && terminal.foreground?.name === "claude",
    isRunning: (terminal) => terminal.foreground?.name === "claude",
    // Claude Code writes ~/.claude/sessions/<pid>.json for each running process.
    async session(pid) {
      const raw = await readTextFile(`${home()}/.claude/sessions/${pid}.json`);
      if (!raw) return null;
      try {
        const s = JSON.parse(raw);
        // `status` is Claude's own: "idle", "busy" (a turn or a background
        // sub-agent running), "shell" (background shells running).
        return isUuid(s.sessionId) ? { id: s.sessionId, startedAt: s.startedAt ?? null, status: s.status ?? null } : null;
      } catch {
        return null;
      }
    },
    hasDraft: draftAfter("❯", "─"),
    hasBackgroundWork: claudeBackgroundWork,
    owns: isUuid,
    quit: "/exit",
    resume: (id) => `claude --resume ${id}`,
  },
  {
    id: "codex",
    name: "Codex",
    icon: "icons/codex.svg",
    experimental: true,
    matches: (agent, terminal) => agent.app === "codex" && terminal.foreground?.name === "codex",
    isRunning: (terminal) => terminal.foreground?.name === "codex",
    // Codex keeps its rollout file open while it runs:
    // ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl
    async session(pid) {
      const r = await exec("ls", ["-l", `/proc/${pid}/fd`]).catch(() => null);
      if (!r || r.code !== 0) return null;
      const m = r.stdout.match(new RegExp(`/rollout-[^\\s]*-(${UUID})\\.jsonl`));
      return m ? { id: m[1], startedAt: null, status: null } : null;
    },
    // Untested: if Codex shows placeholder text in an empty prompt, this
    // reads as a draft and Codex agents simply stay awake.
    hasDraft: draftAfter("›"),
    hasBackgroundWork: async () => false, // unknown for Codex
    owns: isUuid,
    quit: "/quit",
    resume: (id) => `codex resume ${id}`,
  },
  {
    id: "opencode",
    name: "OpenCode",
    icon: "icons/opencode.svg",
    experimental: false,
    matches: (agent, terminal) => agent.app === "opencode" && terminal.foreground?.name === "opencode",
    isRunning: (terminal) => terminal.foreground?.name === "opencode",
    // No `live` labels: agent-resume already brings running OpenCode sessions
    // back after a restart, and two restorers could open one session twice.
    live: false,
    // OpenCode runs every session in one shared service, so only its TUI knows
    // which one a terminal shows. agent-resume's TUI plugin notes it on the
    // terminal (`agent-resume` label); that note is the session.
    async session(pid, terminal) {
      let note;
      try {
        note = JSON.parse(terminal?.labels?.["agent-resume"] ?? "");
      } catch {
        return null;
      }
      if (note?.agent !== "opencode" || note.pid !== pid) return null;
      // Launch flags the resume command would drop (--auto, --server...), or no
      // record of them: stay awake.
      if (note.args_unread || !Array.isArray(note.args) || note.args.length > 0) return null;
      return isOpenCodeId(note.session) ? { id: note.session, startedAt: note.at ?? null, status: null } : null;
    },
    owns: isOpenCodeId,
    hasDraft: openCodeHasDraft,
    hasBackgroundWork: openCodeBusy,
    // A key, not "/exit": OpenCode sends "/exit" as a message when the prompt
    // holds anything, even only spaces or newlines, which look empty on screen.
    // ctrl+d quits from an empty prompt only; otherwise it leaves the text there
    // (ctrl+c would clear it).
    quitKeys: ["ctrl+d"],
    resume: (id) => `opencode --session ${id}`,
  },
];

// `only`: the adapter ids a layout allows to sleep (`props.agents`); every
// agent when it says nothing, none when it says something else.
export const adapterFor = (agent, terminal, only) =>
  ADAPTERS.find((a) => (only === undefined || (Array.isArray(only) && only.includes(a.id))) && a.matches(agent, terminal)) ?? null;
// Unknown ids (a newer version, a typo, a forged label) get no adapter: never
// resume a session with another agent's command.
export const adapterById = (id) => ADAPTERS.find((a) => a.id === id) ?? null;
