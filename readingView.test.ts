// SPDX-License-Identifier: GPL-2.0-only

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
	blockTaskIndexInView,
	tableIndexInView,
	type ReadingViewHost,
} from "./readingView.ts";

/**
 * A tiny stand-in for the DOM: each node lists the selectors it matches, and
 * querySelectorAll returns matching descendants in document order. Enough to
 * model which elements a query can see without pulling in a DOM library.
 */
interface FakeNode {
	matches: string[];
	children: FakeNode[];
	querySelectorAll(selector: string): FakeNode[];
}

function node(matches: string[], ...children: FakeNode[]): FakeNode {
	const self: FakeNode = {
		matches,
		children,
		querySelectorAll(selector) {
			const found: FakeNode[] = [];
			const walk = (n: FakeNode) => {
				for (const child of n.children) {
					if (child.matches.includes(selector)) found.push(child);
					walk(child);
				}
			};
			walk(self);
			return found;
		},
	};
	return self;
}

const BLOCK_TASK = "li.task-list-item:not(.tot-cell-task)";

/**
 * A markdown leaf switched from Live Preview to Reading view (issue #2).
 * view.contentEl holds BOTH pipelines: the hidden Live Preview editor, which
 * renders the note's table as a widget with its own <table>, comes first, and
 * the Reading view the user actually clicks in comes second.
 */
function leafAfterLivePreview(readingTable: FakeNode, readingTask: FakeNode) {
	const editorTable = node(["table"]);
	const editorTask = node([BLOCK_TASK]);
	const livePreview = node(["div"], editorTable, editorTask);
	const reading = node(["div"], readingTable, readingTask);
	const contentEl = node(["div"], livePreview, reading);
	return {
		contentEl,
		previewMode: { containerEl: reading },
	} as unknown as ReadingViewHost;
}

test("table index counts only Reading-view tables, not the hidden Live Preview table (#2)", () => {
	const clicked = node(["table"]);
	const view = leafAfterLivePreview(clicked, node([BLOCK_TASK]));

	// The note has exactly one table, so the clicked table must map to block 0.
	assert.equal(tableIndexInView(view, clicked as unknown as Element), 0);
});

test("block-task index counts only Reading-view tasks, not hidden Live Preview ones (#2)", () => {
	const clicked = node([BLOCK_TASK]);
	const view = leafAfterLivePreview(node(["table"]), clicked);

	// The first task in the note must map to the first block-task source line;
	// an off-by-one here would write to the wrong task.
	assert.equal(blockTaskIndexInView(view, clicked as unknown as Element), 0);
});

test("a table outside the Reading view is not found", () => {
	const view = leafAfterLivePreview(node(["table"]), node([BLOCK_TASK]));
	const stray = node(["table"]);

	assert.equal(tableIndexInView(view, stray as unknown as Element), -1);
});
