export type GridState = {
	rows: string[][];
	// Compatibility fallback: late UI batches can describe only part of the screen.
	authoritativeRows: string[][] | undefined;
	width: number;
	height: number;
	cursorRow: number;
	cursorCol: number;
	mode: string;
	highlights: number[][];
	highlighted: Set<number>;
};

export function emptyGrid(): GridState {
	return { rows: [[]], authoritativeRows: undefined, width: 1, height: 1, cursorRow: 0, cursorCol: 0, mode: "insert", highlights: [[]], highlighted: new Set() }; 
}

export function applyRedraw(grid: GridState, event: [string, unknown[]]): void {
	const [name, args] = event;
	switch (name) {
		case "grid_resize": {
			const [id, width, height] = args as [number, number, number];
			if (id !== 1) return;
			grid.width = width;
			grid.height = height;
			grid.rows = Array.from({ length: height }, () => Array(width).fill(" "));
			grid.highlights = Array.from({ length: height }, () => Array(width).fill(0));
			return;
		}
		case "grid_clear":
			if (args[0] === 1) {
				grid.rows = Array.from({ length: grid.height }, () => Array(grid.width).fill(" "));
				// A late clear can follow a reconciled snapshot. Keep visual
				// highlights until a subsequent line event replaces them.
				if (grid.mode !== "visual" || grid.authoritativeRows === undefined) {
					grid.highlights = Array.from({ length: grid.height }, () => Array(grid.width).fill(0));
				}
			}

			return;
		case "grid_cursor_goto":
			if (args[0] === 1 && grid.authoritativeRows === undefined) {
				[grid.cursorRow, grid.cursorCol] = [args[1] as number, args[2] as number];
			}
			return;
		case "mode_change":
			grid.mode = String(args[0]);
			if (grid.mode !== "visual") grid.highlighted.clear();
			return;
		case "grid_line": {
			const [id, row, col, cells, clear] = args as [number, number, number, unknown[][], boolean];
			if (id !== 1 || !grid.rows[row]) return;
			let column = col;
			let highlight = 0;
			for (const cell of cells) {
				const [text, cellHighlight, repeat = 1] = cell as [string, number | undefined, number?];
				if (cellHighlight !== undefined) highlight = cellHighlight;
				for (let i = 0; i < (repeat ?? 1); i++) for (const char of text) {
					grid.rows[row]![column] = char;
					grid.highlights[row]![column] = highlight;
					if (grid.mode === "visual" && highlight !== 0) grid.highlighted.add(highlight);
					column++;
				}
			}
			if (clear) {
				grid.rows[row]!.fill(" ", column);
				grid.highlights[row]!.fill(0, column);
			}
			return;
		}
		case "grid_scroll": {
			const [id, top, bottom, left, right, rows] = args as [number, number, number, number, number, number];
			if (id !== 1 || rows === 0) return;
			const region = grid.rows.slice(top, bottom).map(row => row.slice(left, right));
			const blank = () => Array(Math.max(0, right - left)).fill(" ");
			const count = Math.min(Math.abs(rows), region.length);
			const shifted = rows > 0
				? region.slice(count).concat(Array.from({ length: count }, blank))
				: Array.from({ length: count }, blank).concat(region.slice(0, -count));
			shifted.forEach((row, index) => grid.rows[top + index]!.splice(left, right - left, ...row));
		}
	}
}

export function clearBufferSnapshot(grid: GridState): void {
	grid.authoritativeRows = undefined;
}

// Buffer text is authoritative until the next input starts; redraw remains the
// source for highlights and mode, but cannot erase a reconciled logical line.
export function setBufferSnapshot(grid: GridState, lines: string[], cursor: [number, number]): void {
	grid.authoritativeRows = lines.map(line => Array.from(line));
	for (let row = 0; row < lines.length; row++) {
		const line = lines[row]!;
		const previousHighlights = grid.highlights[row] ?? [];
		grid.rows[row] = Array.from({ length: Math.max(line.length, grid.width) }, (_, col) => line[col] ?? " ");
		grid.highlights[row] = Array.from({ length: grid.rows[row]!.length }, (_, col) =>
			grid.mode === "visual" ? previousHighlights[col] ?? 0 : 0,
		);
	}
	grid.cursorRow = cursor[0] - 1;
	grid.cursorCol = cursor[1];
}

export function visibleText(grid: GridState): string {
	const rows = grid.authoritativeRows ?? grid.rows;
	return rows.map(row => row.join("").replace(/ +$/u, "")).join("\n").replace(/\n+$/u, "");
}
