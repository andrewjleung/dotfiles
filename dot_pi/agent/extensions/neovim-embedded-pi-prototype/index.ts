/**
 * PROTOTYPE: Embed a headless Neovim UI inside Pi's CustomEditor.
 *
 * Neovim owns input, editing state, mode, cursor, and rendering. Pi only
 * forwards editor input, preserves application submission, and displays the
 * redraw stream.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { attach, type NeovimClient } from "neovim";
import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { applyRedraw, emptyGrid, setBufferSnapshot, type GridState, visibleText } from "./grid-state";

class EmbeddedNeovimEditor extends CustomEditor {
	private grid: GridState = emptyGrid();
	private inputQueue = Promise.resolve();
	private flushWaiters: Array<() => void> = [];
	private error: string | undefined;
	private visualAnchor: [number, number] | undefined;

	constructor(
		tui: ConstructorParameters<typeof CustomEditor>[0],
		theme: ConstructorParameters<typeof CustomEditor>[1],
		keybindings: ConstructorParameters<typeof CustomEditor>[2],
		private readonly nvim: NeovimClient,
		private readonly setEditorText: (text: string) => void,
	) {
		super(tui, theme, keybindings);
		nvim.on("notification", (method: string, args: unknown[]) => {
			if (method !== "redraw") return;
			for (const event of args) applyRedraw(this.grid, event as [string, unknown[]]);
			if (args.some(event => (event as unknown[])[0] === "flush")) {
				const waiters = this.flushWaiters.splice(0);
				waiters.forEach(resolve => resolve());
			}
			trace(`redraw cursor=${this.grid.cursorRow}:${this.grid.cursorCol} mode=${this.grid.mode} text=${JSON.stringify(visibleText(this.grid))}`);
			this.invalidate();
			this.tui.requestRender();
		});
		// Attach only after the redraw listener exists; uiAttach emits the initial
		// grid snapshot synchronously/asynchronously during setup.
		void nvim.uiAttach(120, 20, { rgb: true, ext_linegrid: true });
		// Seed the logical snapshot immediately. Otherwise Neovim's initial
		// screen-sized grid exposes its filler `~` rows until the first edit.
		void this.syncBufferSnapshot().then(() => {
			this.invalidate();
			this.tui.requestRender();
		}).catch(error => this.reportError(error));
	}

	handleInput(data: string): void {
		trace(`input ${JSON.stringify(data)}`);
		// Application shortcuts must bypass Neovim; Ctrl+C is Pi's clear/abort
		// action, not an editor character or interrupt.
		if (matchesKey(data, "ctrl+c")) {
			super.handleInput(data);
			this.inputQueue = this.inputQueue.then(() => this.clearNeovimBuffer()).catch(error => this.reportError(error));
			return;
		}
		// Pi retains ownership of its existing send lifecycle.
		if (data === "\r" || data === "\n") {
			this.inputQueue = this.inputQueue.then(async () => {
				this.setEditorText(this.text());
				super.handleInput(data);
				await this.clearNeovimBuffer();
			}).catch(error => this.reportError(error));
			return;
		}

		const pasted = bracketedPaste(data);
		if (pasted !== undefined) {
			this.inputQueue = this.inputQueue.then(async () => {
				await this.nvim.request("nvim_paste", [pasted, false, -1]);
				await this.refreshAndWait(true);
				await this.syncBufferSnapshot();
				this.tui.requestRender();
			}).catch(error => this.reportError(error));
			return;
		}

		const translated = translateTerminalInput(data);
		const forceFull = this.grid.mode === "normal" || visibleText(this.grid).includes("\n");
		trace(`forward ${JSON.stringify(translated)}`);
		this.inputQueue = this.inputQueue.then(async () => {
			await this.nvim.input(translated);
			await this.refreshAndWait(forceFull);
			await this.syncBufferSnapshot();
			await nextTick();
			this.tui.requestRender();
		});
		void this.inputQueue.catch(error => this.reportError(error));
	}

	render(width: number): string[] {
		trace(`render width=${width} cursor=${this.grid.cursorRow}:${this.grid.cursorCol}`);
		const rows = this.grid.authoritativeRows ?? this.grid.rows;
		const lines = rows.map((row, rowIndex) => {
			const cursorCol = rowIndex === this.grid.cursorRow ? Math.min(this.grid.cursorCol, row.length) : -1;
			// In insert mode Neovim places the cursor one cell past the final
			// character. Render that virtual blank cell so the cursor remains visible.
			const cellCount = Math.max(row.length, cursorCol + 1);
			const rendered = Array.from({ length: cellCount }, (_, col) => {
				const char = row[col] ?? " ";
				const selected = this.visualCellSelected(rowIndex, col) || this.grid.highlighted.has(this.grid.highlights[rowIndex]?.[col] ?? 0);
				const cursor = col === cursorCol;
				return selected || cursor ? `\x1b[7m${char}\x1b[27m` : char;
			}).join("");
			return truncateToWidth(rendered || " ", width, "");
		});
		const label = this.error ? ` NVIM ERROR: ${this.error} ` : ` ${this.grid.mode.toUpperCase()} `;
		// Keep Pi's status indicator outside Neovim's grid. Appending it to the
		// last grid row makes it move as text wraps, scrolls, or changes width.
		const topBorder = this.borderColor("─".repeat(Math.max(0, width)));
		const bottomBorder = formatStatusBorder(label, width, text => this.borderColor(text));
		return [topBorder, ...(lines.length ? lines : [""]), bottomBorder];
	}

	private async refreshAndWait(full: boolean): Promise<void> {
		const flushed = new Promise<void>(resolve => this.flushWaiters.push(resolve));
		await refreshGrid(this.nvim, full);
		await flushed;
		// Attach/detach can queue one final redraw batch after flush.
		await nextTick();
		await nextTick();
	}

	private async clearNeovimBuffer(): Promise<void> {
		await this.nvim.buffer.setLines([""], { start: 0, end: -1, strictIndexing: false });
		await this.refreshAndWait(true);
		await this.syncBufferSnapshot();
	}

	private async syncBufferSnapshot(): Promise<void> {
		const visual = this.grid.mode === "visual" ? await this.nvim.eval('getpos("v")') : undefined;
		const [lines, cursor] = await Promise.all([this.nvim.buffer.lines, this.nvim.window.cursor]);
		setBufferSnapshot(this.grid, lines, cursor);
		this.visualAnchor = Array.isArray(visual) && visual.length >= 3
			? [Number(visual[1]) - 1, Number(visual[2]) - 1]
			: undefined;
	}

	private visualCellSelected(row: number, col: number): boolean {
		if (this.grid.mode !== "visual" || !this.visualAnchor) return false;
		const [anchorRow, anchorCol] = this.visualAnchor;
		const cursorRow = this.grid.cursorRow;
		const cursorCol = this.grid.cursorCol;
		const [startRow, startCol, endRow, endCol] = anchorRow < cursorRow || (anchorRow === cursorRow && anchorCol <= cursorCol)
			? [anchorRow, anchorCol, cursorRow, cursorCol]
			: [cursorRow, cursorCol, anchorRow, anchorCol];
		return row >= startRow && row <= endRow &&
			(startRow === endRow ? col >= startCol && col <= endCol :
				row === startRow ? col >= startCol : row === endRow ? col <= endCol : true);
	}

	private reportError(error: unknown): void {
		this.error = error instanceof Error ? error.message : String(error);
		this.invalidate();
		this.tui.requestRender();
	}

	private text(): string {
		return visibleText(this.grid);
	}
}

function formatStatusBorder(label: string, width: number, border: (text: string) => string): string {
	if (width <= 0) return "";
	if (width === 1) return border("─");
	const text = truncateToWidth(label, Math.max(0, width - 2), "");
	const gap = Math.max(0, width - 2 - visibleWidth(text));
	return `${border("─")}${text}${border("─".repeat(gap))}${border("─")}`;
}

function translateTerminalInput(data: string): string {
	const keys: Record<string, string> = {
		"\u001b": "<Esc>", "\u001b[27u": "<Esc>", "\u007f": "<BS>", "\u0008": "<BS>",
		"\u001b[A": "<Up>", "\u001b[B": "<Down>", "\u001b[C": "<Right>", "\u001b[D": "<Left>",
		"\u001b[H": "<Home>", "\u001b[F": "<End>", "\u001b[3~": "<Del>",
		"\u001b[5~": "<PageUp>", "\u001b[6~": "<PageDown>",
	};
	return keys[data] ?? data;
}

function trace(message: string): void {
	if (process.env.PI_NVIM_TRACE) appendFileSync(process.env.PI_NVIM_TRACE, `${message}\n`);
}

async function refreshGrid(nvim: NeovimClient, full: boolean): Promise<void> {
	if (full) {
		await nvim.uiDetach();
		await nvim.uiAttach(120, 20, { rgb: true, ext_linegrid: true });
		return;
	}
	await nvim.uiTryResize(121, 20);
	await nvim.uiTryResize(120, 20);
}

function nextTick(): Promise<void> {
	return new Promise(resolve => setImmediate(resolve));
}

function bracketedPaste(data: string): string | undefined {
	if (!data.startsWith("\u001b[200~") || !data.endsWith("\u001b[201~")) return undefined;
	return data.slice(6, -6);
}

async function startNeovim(): Promise<{ nvim: NeovimClient; proc: ChildProcess }> {
	const proc = spawn("nvim", ["--headless", "--embed", "--clean", "-u", "NONE", "-i", "NONE", "-n"], { stdio: ["pipe", "pipe", "pipe"] });
	const nvim = attach({ proc, options: { logger: { level: "error", info() {}, warn() {}, error() {}, debug() {} } } });
	await nvim.command("setlocal buftype=nofile bufhidden=hide noswapfile");
	return { nvim, proc };
}

export default function (pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const { nvim, proc } = await startNeovim();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => new EmbeddedNeovimEditor(tui, theme, keybindings, nvim, text => ctx.ui.setEditorText(text)));
		pi.on("session_shutdown", async () => {
			try { await nvim.uiDetach(); await nvim.quit(); } finally { if (!proc.killed) proc.kill(); }
		});
	});
}
