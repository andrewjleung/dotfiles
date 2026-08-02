import assert from "node:assert/strict";
import { applyRedraw, emptyGrid, setBufferSnapshot, visibleText } from "./grid-state";

const grid = emptyGrid();
applyRedraw(grid, ["grid_resize", [1, 10, 3]]);
applyRedraw(grid, ["grid_clear", [1]]);
applyRedraw(grid, ["grid_line", [1, 0, 0, [["h", 0], ["e", 0], ["l", 0, 2], ["o", 0]], false]]);
applyRedraw(grid, ["grid_cursor_goto", [1, 0, 5]]);
assert.equal(visibleText(grid), "hello");
assert.deepEqual([grid.cursorRow, grid.cursorCol], [0, 5]);

// Normal-mode motion followed by insert redraws the complete changed line.
applyRedraw(grid, ["grid_cursor_goto", [1, 0, 4]]);
applyRedraw(grid, ["mode_change", ["insert", 2]]);
applyRedraw(grid, ["grid_line", [1, 0, 0, [["X"], ["h"], ["e"], ["l", 0, 2], ["o"]], false]]);
applyRedraw(grid, ["grid_cursor_goto", [1, 0, 1]]);
assert.equal(visibleText(grid), "Xhello");
assert.equal(grid.mode, "insert");
assert.deepEqual([grid.cursorRow, grid.cursorCol], [0, 1]);

// Omitted highlight IDs inherit the previous cell's highlight in linegrid.
applyRedraw(grid, ["mode_change", ["visual", 1]]);
applyRedraw(grid, ["grid_line", [1, 0, 0, [["a", 44], ["b"], ["c"], ["d"], ["e", 0]], false]]);
assert.deepEqual(grid.highlights[0]!.slice(0, 5), [44, 44, 44, 44, 0]);
assert.equal(grid.highlighted.has(44), true);

// A clearing redraw must remove stale trailing cells.
applyRedraw(grid, ["grid_line", [1, 0, 0, [["X"]], true]]);
assert.equal(visibleText(grid), "X");

// A late UI batch must not erase text reconciled from Neovim's buffer.
setBufferSnapshot(grid, ["two", "one"], [2, 0]);
applyRedraw(grid, ["grid_line", [1, 0, 0, [["t", 44]], false]]);
applyRedraw(grid, ["grid_clear", [1]]);
applyRedraw(grid, ["grid_line", [1, 0, 0, [["two", 44]], true]]);
assert.equal(visibleText(grid), "two\none");
assert.equal(grid.highlights[0]?.[0], 44);
applyRedraw(grid, ["grid_cursor_goto", [1, 0, 0]]);
assert.deepEqual([grid.cursorRow, grid.cursorCol], [1, 0]);

console.log("grid-state render eval: ok");
