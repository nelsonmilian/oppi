/**
 * oppi (nelsonmilian fork): Pi's four default tools rebuilt from the Harness Leaderboard findings.
 *
 * Unlike upstream, this fork keeps Pi's own system prompt: APPEND_SYSTEM.md, skills, AGENTS.md,
 * the Pi docs block, the model line and all other extension tools. The tools add their own
 * promptSnippet and promptGuidelines instead of replacing the prompt.
 *
 *   bash   default timeout, stated in the tool description and in the result; on timeout only the
 *          foreground command is stopped, background jobs (`cmd &`, nohup, setsid, daemons) keep
 *          running (Linux exact; macOS stops only the shell after SIGINT); output goes to a file,
 *          so a chatty background job can neither block the call nor die of SIGPIPE; long output
 *          keeps 1/3 head + 2/3 tail, cut on line boundaries, with the full output saved and a
 *          `sed -n` hint; carriage-return progress bars are collapsed.
 *   read   Pi's read, but an image result names its file.
 *   edit   Pi's multi-edit, but the result shows the new lines with their line numbers (no bare
 *          "success"); a failed call names every edit not found, with the closest lines in the file.
 *   write  Pi's write, but the result says what was written.
 *   all    common argument aliases (file_path, cmd, old_string, ...) are accepted; anything else
 *          fails with Pi's validation error, which names the expected parameter.
 *
 *   context  optional pruning of old long tool outputs (off by default; see PRUNE_AT_TOKENS).
 *   git    a fallback identity when none is configured.
 *
 * Settings (environment): OPPI_BASH_TIMEOUT (seconds, default 300), OPPI_MAX_OUTPUT_CHARS (default
 * 12000), OPPI_OUTPUT_DIR (default /tmp/oppi-output), OPPI_EDIT_SNIPPET_CHARS (default 800),
 * OPPI_PRUNE_AT_TOKENS (default 0: off), OPPI_PRUNE_STEP_TOKENS, OPPI_PRUNE_MIN_CHARS, OPPI_PRUNE_KEEP_RECENT.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const num = (name: string, fallback: number) => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const DEFAULT_TIMEOUT_S = num("OPPI_BASH_TIMEOUT", 300);
const MAX_TIMEOUT_S = 24 * 3600;
const MAX_OUTPUT_CHARS = num("OPPI_MAX_OUTPUT_CHARS", 12_000);
const OUTPUT_DIR = process.env.OPPI_OUTPUT_DIR || "/tmp/oppi-output";
const KILL_GRACE_MS = 2_000;
const EDIT_SNIPPET_CHARS = num("OPPI_EDIT_SNIPPET_CHARS", 800);
// Context pruning: once the conversation passes PRUNE_AT_TOKENS (estimated), tool results over
// PRUNE_MIN_CHARS that are older than the last PRUNE_KEEP_RECENT results become a short note that
// points to the full text on disk. Pruning happens in steps (the next one only after the context has
// grown PRUNE_STEP_TOKENS more), and a result once shortened stays shortened, so the prompt prefix,
// and with it the provider's prompt cache, is stable between steps. Off by default (OPPI_PRUNE_AT_TOKENS=0):
// each step makes the provider re-read the prompt after the first shortened result without its cache.
// Replayed on oppi's leaderboard trajectories (deep-swe, at 60000/100000), it cuts input cost about 11% at
// a 5x cached-input discount (GLM-5.3-Flash) but adds about 3% at a 33x discount (DeepSeek-V4.1-Flash).
const PRUNE_AT_TOKENS = Number(process.env.OPPI_PRUNE_AT_TOKENS ?? 0);
const PRUNE_STEP_TOKENS = num("OPPI_PRUNE_STEP_TOKENS", 100_000);
const PRUNE_MIN_CHARS = num("OPPI_PRUNE_MIN_CHARS", 4_000);
const PRUNE_KEEP_RECENT = num("OPPI_PRUNE_KEEP_RECENT", 10);

// ---------------------------------------------------------------------------------------------
// Argument aliases: what models from other harnesses send. Unknown keys are left for Pi's validator.
// ---------------------------------------------------------------------------------------------

function alias(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/**
 * After aliasing: a missing required argument fails here with a message that lists every parameter,
 * instead of reaching the tool (or Pi's validator, which names only the missing one).
 */
function requireArgs(tool: string, args: unknown, params: Record<string, string>, required: string[]): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = { file_path: "path", filePath: "path", filename: "path", file: "path", absolute_path: "path" };

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

/** Keep what a terminal would show: text after the last carriage return on each line (progress bars). */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker
 * in the middle. `fullPath` is where the complete output is saved.
 */
export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) tailStart = text.length - tailBudget;
	else tailStart += 1;
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = countLines(text);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = tailStart - headEnd;
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

const SIGINT_BIT = 1n << 1n; // signal 2 -> bit 1 of the SigIgn mask

/** Pids in process group `pgid` (Linux: /proc; elsewhere: ps). */
function groupMembers(pgid: number): number[] {
	if (existsSync("/proc/self/stat")) {
		const pids: number[] = [];
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				if (Number(fields[2]) === pgid) pids.push(Number(entry)); // state ppid pgrp ...
			} catch {}
		}
		return pids;
	}
	const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
	return (ps.stdout || "")
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, group]) => group === pgid && pid > 0)
		.map(([pid]) => pid);
}

/**
 * A process the shell started with `&`: a non-interactive shell runs asynchronous commands with
 * SIGINT ignored, and an ignored signal stays ignored across exec. (Linux only; elsewhere: false.)
 */
function isBackgroundJob(pid: number): boolean {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
		return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
	} catch {
		return false;
	}
}

const signal = (pid: number, sig: NodeJS.Signals) => {
	try {
		process.kill(pid, sig);
	} catch {}
};

/**
 * Stop the foreground part of a command without stopping background jobs it started.
 * SIGINT goes to the whole group; background jobs ignore it.
 * On Linux, /proc tells which processes still ignore SIGINT, so SIGKILL goes to the rest of the
 * foreground. macOS does not show ignored signals through ps, so after the grace period only the
 * shell is killed. Foreground commands that ignore SIGINT can keep running after a timeout there.
 */
async function stopForeground(pgid: number, exited: () => boolean): Promise<void> {
	signal(-pgid, "SIGINT");
	const deadline = Date.now() + KILL_GRACE_MS;
	while (!exited() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	if (exited()) return;
	if (existsSync("/proc/self/status")) {
		for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) signal(pid, "SIGKILL");
	}
	signal(pgid, "SIGKILL"); // the shell itself
}

let runCounter = 0;

/**
 * Environment for the model's shell commands. When git has no user identity, commits fail with
 * "Author identity unknown", often on the leaderboard. A fallback identity goes in a
 * global config file that includes the real one afterwards, so any identity the user, the system or
 * the repository sets still wins. Computed once.
 */
let shellEnv: NodeJS.ProcessEnv | undefined;
function shellEnvironment(): NodeJS.ProcessEnv {
	if (shellEnv) return shellEnv;
	shellEnv = process.env;
	try {
		const has = (key: string) => spawnSync("git", ["config", "--get", key], { encoding: "utf8", timeout: 5_000 }).stdout?.trim();
		if (process.env.GIT_CONFIG_GLOBAL || process.env.GIT_AUTHOR_NAME || has("user.email") || has("user.name")) return shellEnv;
		if (spawnSync("git", ["--version"], { timeout: 5_000 }).status !== 0) return shellEnv;
		mkdirSync(OUTPUT_DIR, { recursive: true });
		const file = join(OUTPUT_DIR, "gitconfig");
		const home = process.env.HOME || "/root";
		const real = [process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "git", "config") : join(home, ".config", "git", "config"), join(home, ".gitconfig")];
		const includes = real.map((path) => `[include]\n\tpath = ${path}\n`).join("");
		writeFileSync(file, `[user]\n\tname = oppi\n\temail = oppi@localhost\n${includes}`);
		shellEnv = { ...process.env, GIT_CONFIG_GLOBAL: file };
	} catch {}
	return shellEnv;
}

interface ShellRun {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	seconds: number;
	output: string;
	outputFile: string;
}

async function runShell(command: string, cwd: string, timeoutS: number, abort?: AbortSignal): Promise<ShellRun> {
	mkdirSync(OUTPUT_DIR, { recursive: true });
	const outputFile = join(OUTPUT_DIR, `run-${process.pid}-${++runCounter}.log`);
	const fd = openSync(outputFile, "w");
	const started = Date.now();
	// stdout and stderr go to a file, not a pipe: a background job that keeps the descriptor can
	// write to it forever without blocking this call or getting SIGPIPE when the call returns.
	const child = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", fd, fd], env: shellEnvironment() });
	closeSync(fd);
	let exited = false;
	let timedOut = false;
	let aborted = false;
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			resolve({ code, sig });
		});
	});
	const pgid = child.pid as number;
	const timer = setTimeout(() => {
		timedOut = true;
		void stopForeground(pgid, () => exited);
	}, timeoutS * 1000);
	const onAbort = () => {
		aborted = true;
		signal(-pgid, "SIGKILL");
	};
	abort?.addEventListener("abort", onAbort, { once: true });
	try {
		const { code, sig } = await done;
		const size = statSync(outputFile).size;
		const buffer = Buffer.alloc(size);
		const readFd = openSync(outputFile, "r");
		try {
			// only what was written up to now: background jobs may keep appending
			let offset = 0;
			while (offset < size) {
				const n = readSync(readFd, buffer, offset, size - offset, offset);
				if (n <= 0) break;
				offset += n;
			}
		} finally {
			closeSync(readFd);
		}
		return {
			exitCode: code,
			signal: sig,
			timedOut,
			aborted,
			seconds: (Date.now() - started) / 1000,
			output: buffer.toString("utf8"),
			outputFile,
		};
	} finally {
		clearTimeout(timer);
		abort?.removeEventListener("abort", onAbort);
	}
}

function formatSeconds(s: number): string {
	return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to run" }),
	timeout: Type.Optional(Type.Number({ description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S})` })),
});

function bashTool() {
	return {
		name: "bash",
		label: "bash",
		description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${DEFAULT_TIMEOUT_S}s unless timeout is set; background jobs (cmd > log 2>&1 &) keep running. Output over ${MAX_OUTPUT_CHARS} chars keeps the start and end, and the full output is saved to a file.`,
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: [
			"You can inspect PI_* environment variables for current model and session details.",
			`Use bash with a larger timeout (seconds) for tests and builds that need more than ${DEFAULT_TIMEOUT_S} s.`,
			"Use bash for tests and builds in the foreground so you see their result.",
			"Use bash background jobs (`nohup CMD > /tmp/NAME.log 2>&1 &`) only for servers and daemons.",
		],
		parameters: bashSchema,
		prepareArguments: (args: unknown) => {
			const out = alias(args, { cmd: "command", script: "command", timeout_seconds: "timeout", timeoutSeconds: "timeout", timeout_sec: "timeout" }) as Record<string, unknown>;
			if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(_id: string, params: { command: string; timeout?: number }, abort: AbortSignal | undefined, _onUpdate: unknown, ctx: { cwd?: string } | undefined) {
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(`Invalid timeout ${requested}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`);
			}
			const timeoutS = Math.min(requested ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
			const cwd = ctx?.cwd || process.cwd();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
			const run = await runShell(params.command, cwd, timeoutS, abort);
			let fullPath: string | undefined;
			let output = collapseCarriageReturns(run.output);
			if (output.length > MAX_OUTPUT_CHARS) {
				fullPath = run.outputFile.replace(/\.log$/, ".full.log");
				copyFileSync(run.outputFile, fullPath); // a snapshot: background jobs may still append to the original
			}
			try {
				unlinkSync(run.outputFile);
			} catch {}
			output = truncateMiddle(output, MAX_OUTPUT_CHARS, fullPath).text;
			const notes: string[] = [];
			if (run.aborted) notes.push("[command aborted]");
			else if (run.timedOut)
				notes.push(
					`[timed out after ${formatSeconds(timeoutS)}: the command was stopped; background jobs it started are still running. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
				);
			else if (run.exitCode !== 0) notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
			if (!run.timedOut && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);
			const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			return {
				content: [{ type: "text" as const, text }],
				details: { exitCode: run.exitCode, timedOut: run.timedOut, seconds: run.seconds, fullOutputPath: fullPath },
				isError: run.aborted || run.timedOut || run.exitCode !== 0,
			};
		},
	};
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		promptSnippet: "Read file contents",
		promptGuidelines: [
			"Use read to examine files instead of cat, head, or sed.",
			"Use read to view a whole section at once instead of many small slices.",
			"When calls do not depend on each other, make the read and bash calls together in one response.",
			...(PRUNE_AT_TOKENS > 0 ? ["Old long tool outputs may be shortened to a note that says where the full text is. Use read on that file again when you need it."] : []),
		],
		prepareArguments: (args: unknown) =>
			requireArgs("read", alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }), { path: "string", offset: "first line, 1-based", limit: "number of lines" }, ["path"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result = await base.execute(id, params, abort, onUpdate, ctx);
			const content = result.content.map((block: any) =>
				block.type === "text" && block.text.startsWith("Read image file [")
					? { ...block, text: block.text.replace(/^Read image file \[/, `Image ${params.path} [`) }
					: block,
			);
			return { ...result, content };
		},
	};
}

const editSchema = Type.Object({
	path: Type.String(),
	edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
});

/**
 * Pi's diff (- old, + new, 4 context lines, line numbers) cut to what the model does not already have:
 * the new lines with their numbers and one line of context on each side. The removed lines are the
 * model's own oldText. A gap between hunks is shown as "...".
 */
export function compactDiff(diff: string, limit = EDIT_SNIPPET_CHARS): string {
	// Pi numbers context lines by the old file; renumber them by the new file, as the + lines are.
	let shift = 0;
	const lines = diff
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const m = /^([ +-])(\s*)(\d+)( .*|)$/.exec(line);
			if (!m) return line;
			if (m[1] === "+") shift++;
			else if (m[1] === "-") shift--;
			else {
				const renumbered = String(Number(m[3]) + shift);
				return ` ${renumbered.padStart(m[2].length + m[3].length, " ")}${m[4]}`;
			}
			return line;
		});
	const kind = (line: string) => (line.startsWith("+") ? "+" : line.startsWith("-") ? "-" : " ");
	const keep = lines.map((line, i) => {
		const k = kind(line);
		if (k === "+") return true;
		if (k === "-") return false;
		if (/^\s+\.\.\.\s*$/.test(line)) return false;
		const near = (j: number) => j >= 0 && j < lines.length && kind(lines[j]) !== " ";
		return near(i - 1) || near(i + 1);
	});
	const out: string[] = [];
	let gap = false;
	lines.forEach((line, i) => {
		if (!keep[i]) {
			gap = out.length > 0;
			return;
		}
		if (gap && kind(line) !== "+" && out[out.length - 1] !== "...") out.push("...");
		gap = false;
		out.push(line);
	});
	let text = out.join("\n");
	if (text.length > limit) {
		const cut = text.lastIndexOf("\n", limit);
		text = `${text.slice(0, cut > limit / 2 ? cut : limit)}\n[... cut; read the file to see the rest]`;
	}
	return text;
}

const lineKey = (line: string) => line.trim().replace(/\s+/g, " ");

/**
 * Why an edit's oldText was not found, and where the file has something close: the best window of
 * lines by matching lines (whitespace ignored), shown with line numbers as the file has them.
 */
export function closestMatch(content: string, oldText: string, maxLines = 12): string | undefined {
	const fileLines = content.split("\n");
	const want = oldText.replace(/\n$/, "").split("\n");
	const keys = want.map(lineKey);
	const anchor = keys.findIndex((k) => k.length >= 3);
	if (anchor === -1) return undefined;
	let best = -1;
	let bestScore = 0;
	for (let i = 0; i < fileLines.length; i++) {
		if (lineKey(fileLines[i]) !== keys[anchor]) continue;
		const start = i - anchor;
		let score = 0;
		for (let j = 0; j < keys.length; j++) if (start + j >= 0 && start + j < fileLines.length && lineKey(fileLines[start + j]) === keys[j]) score++;
		if (score > bestScore) [best, bestScore] = [start, score];
	}
	if (best === -1) {
		// no line matches the anchor: look for the first line as a substring (a renamed or rewrapped line)
		const needle = keys[anchor].slice(0, 40);
		const at = fileLines.findIndex((line) => lineKey(line).includes(needle));
		if (at === -1) return undefined;
		best = Math.max(0, at - anchor);
	}
	const from = Math.max(0, best);
	const to = Math.min(fileLines.length, from + Math.min(Math.max(want.length, 3), maxLines));
	const width = String(to).length;
	const shown = fileLines.slice(from, to).map((line, k) => `${String(from + k + 1).padStart(width, " ")}| ${line.replace(/\t/g, "→\t")}`);
	const sameOnTrim = bestScore === keys.length && bestScore > 0;
	const why = sameOnTrim ? "The same lines are there with different indentation or spacing" : `Closest lines (${bestScore}/${keys.length} lines match ignoring whitespace)`;
	return `${why}, lines ${from + 1}-${to} (tabs shown as →):\n${shown.join("\n")}`;
}

const stripTrailing = (text: string) => text.replace(/[ \t]+$/gm, "");

/**
 * Pi's edit error, plus for every edit whose oldText is not in the file (Pi names only the first):
 * which one, and the closest lines. Pi applies all edits or none, so the error also says the file is
 * unchanged.
 */
function editFailure(error: unknown, params: any, cwd: string): string {
	const message = error instanceof Error ? error.message : String(error);
	if (!/Could not find/.test(message) || typeof params?.path !== "string" || !Array.isArray(params?.edits)) return message;
	let content: string;
	try {
		const path = params.path.startsWith("~/") ? join(process.env.HOME || "", params.path.slice(2)) : params.path;
		content = readFileSync(isAbsolute(path) ? path : resolve(cwd, path), "utf8").replace(/\r\n/g, "\n");
	} catch {
		return message;
	}
	const plain = stripTrailing(content);
	const notes: string[] = [];
	params.edits.forEach((edit: any, i: number) => {
		const oldText = String(edit?.oldText ?? "").replace(/\r\n/g, "\n");
		if (oldText && (content.includes(oldText) || plain.includes(stripTrailing(oldText)))) return;
		const hint = oldText ? closestMatch(content, oldText) : undefined;
		notes.push(`edits[${i}] not found.${hint ? ` ${hint}` : " No similar lines in the file; read it again."}`);
	});
	if (notes.length === 0) return message;
	return `${message} No edit was applied; the file is unchanged.\n${notes.join("\n")}`;
}

function editTool(cwd: string) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		parameters: editSchema,
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the new lines with their line numbers.",
		promptSnippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
		promptGuidelines: [
			"Use edit for targeted changes. Batch changes to one file in a single call.",
			"Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
		],
		prepareArguments: (args: unknown) => {
			let out = alias(args, PATH_ALIASES) as Record<string, any>;
			out = alias(out, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }) as Record<string, any>;
			if (Array.isArray(out?.edits))
				out.edits = out.edits.map((e: unknown) => alias(e, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }));
			const prepared = base.prepareArguments ? base.prepareArguments(out) : out;
			return requireArgs("edit", prepared, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]);
		},
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			let result: any;
			try {
				result = await base.execute(id, params, abort, onUpdate, ctx);
			} catch (error) {
				throw new Error(editFailure(error, params, ctx?.cwd || cwd));
			}
			const diff: string = result.details?.diff ?? "";
			const snippet = diff ? `\n${compactDiff(diff)}` : "";
			const n = params.edits?.length ?? 1;
			return { ...result, content: [{ type: "text", text: `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}). New lines:${snippet}` }] };
		},
	};
}

function writeTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		promptSnippet: "Create or overwrite files",
		promptGuidelines: ["Use write only for new files or complete rewrites."],
		prepareArguments: (args: unknown) =>
			requireArgs("write", alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }), { path: "string", content: "string" }, ["path", "content"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const content: string = params.content ?? "";
			const lines = countLines(content);
			return { ...result, content: [{ type: "text", text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).` }] };
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Context pruning
// ---------------------------------------------------------------------------------------------

/** Characters the model sees for one message: text, reasoning and tool-call arguments (not `details`). */
function messageChars(message: any): number {
	const content = message?.content;
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const block of content) {
		if (block?.type === "text") n += block.text?.length ?? 0;
		else if (block?.type === "thinking") n += block.thinking?.length ?? 0;
		else if (block?.type === "toolCall") n += JSON.stringify(block.arguments ?? {}).length;
		else if (block?.type === "image") n += 4_000; // a rough share; images are never pruned
	}
	return n;
}

const estimateTokens = (messages: any[]) => Math.ceil(messages.reduce((n, m) => n + messageChars(m), 0) / 4);

function describeCall(call: { name?: string; arguments?: any } | undefined): string {
	if (!call) return "tool";
	const args = call.arguments ?? {};
	if (call.name === "bash" && typeof args.command === "string") {
		const command = args.command.replace(/\s+/g, " ").trim();
		return `bash \`${command.length > 100 ? `${command.slice(0, 100)}…` : command}\``;
	}
	if (typeof args.path === "string") return `${call.name} ${args.path}`;
	return call.name ?? "tool";
}

export class ContextPruner {
	private notes = new Map<string, string>();
	private nextAt: number;
	private saved = 0;

	constructor(
		private atTokens = PRUNE_AT_TOKENS,
		private stepTokens = PRUNE_STEP_TOKENS,
		private minChars = PRUNE_MIN_CHARS,
		private keepRecent = PRUNE_KEEP_RECENT,
		private dir = OUTPUT_DIR,
	) {
		this.nextAt = atTokens;
	}

	private apply(messages: any[]): any[] {
		if (this.notes.size === 0) return messages;
		return messages.map((m) => (m?.role === "toolResult" && this.notes.has(m.toolCallId) ? { ...m, content: [{ type: "text", text: this.notes.get(m.toolCallId) }] } : m));
	}

	private note(result: any, call: { name?: string; arguments?: any } | undefined, text: string): string {
		mkdirSync(this.dir, { recursive: true });
		const file = join(this.dir, `pruned-${process.pid}-${++this.saved}.txt`);
		writeFileSync(file, text);
		const lines = countLines(text);
		let tail = text.replace(/\n+$/, "").split("\n").slice(-3).join("\n");
		if (tail.length > 300) tail = `…${tail.slice(-300)}`;
		return `[Output of ${describeCall(call)} (${text.length} chars, ${lines} lines) shortened to save context. Full text: ${file} (read it, or grep -n PATTERN ${file}). It ended with:\n${tail}]`;
	}

	/** The messages to send, or undefined when nothing changes. */
	prune(messages: any[]): any[] | undefined {
		if (!(this.atTokens > 0) || !Array.isArray(messages)) return undefined;
		let current = this.apply(messages);
		if (estimateTokens(current) >= this.nextAt) {
			const calls = new Map<string, { name?: string; arguments?: any }>();
			for (const m of current)
				if (m?.role === "assistant" && Array.isArray(m.content))
					for (const block of m.content) if (block?.type === "toolCall") calls.set(block.id, { name: block.name, arguments: block.arguments });
			const results = current.filter((m) => m?.role === "toolResult");
			for (const m of results.slice(0, Math.max(0, results.length - this.keepRecent))) {
				if (this.notes.has(m.toolCallId) || !Array.isArray(m.content) || m.content.some((b: any) => b?.type !== "text")) continue;
				const text = m.content.map((b: any) => b.text ?? "").join("\n");
				if (text.length < this.minChars) continue;
				try {
					this.notes.set(m.toolCallId, this.note(m, calls.get(m.toolCallId), text));
				} catch {}
			}
			current = this.apply(messages);
			this.nextAt = Math.max(this.atTokens, estimateTokens(current) + this.stepTokens);
		}
		return this.notes.size ? current : undefined;
	}
}

export default function oppi(pi: ExtensionAPI) {
	const pruner = new ContextPruner();
	pi.on("context", (event: any) => {
		const messages = pruner.prune(event.messages);
		return messages ? { messages } : undefined;
	});
	const cwd = process.cwd();
	pi.registerTool(bashTool() as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);
}
