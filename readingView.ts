// SPDX-License-Identifier: GPL-2.0-only

/**
 * DOM lookups for a markdown leaf in Reading view. Kept free of Obsidian
 * imports (structural types only) so they can be unit-tested with plain Node.
 */

/** The part of a MarkdownView these lookups need. */
export interface ReadingViewHost {
	previewMode: { containerEl: ParentNode };
}

/** Table cells that may hold a task. */
export const CELL_SELECTOR = "td, th";

/**
 * Source block tasks in the rendered view. Excludes our synthesized table-cell
 * li's - they carry task-list-item so themes style them, but they are not
 * source block tasks and must not count toward the DOM index.
 */
export const BLOCK_TASK_SELECTOR = "li.task-list-item:not(.tot-cell-task)";

/**
 * The element that Reading-view queries are scoped to. Not view.contentEl:
 * that also holds the (hidden) Live Preview editor, whose table widgets
 * render their own <table>s, so counting there shifts every DOM index the
 * write-back maps to source (issue #2).
 */
export function readingRoot(view: ReadingViewHost): ParentNode {
	return view.previewMode.containerEl;
}

/** Position of `table` among the view's tables, or -1 if it isn't one of them. */
export function tableIndexInView(view: ReadingViewHost, table: Element): number {
	return Array.from<Element>(readingRoot(view).querySelectorAll("table")).indexOf(table);
}

/** Position of `li` among the view's block tasks, or -1 if it isn't one of them. */
export function blockTaskIndexInView(view: ReadingViewHost, li: Element): number {
	return Array.from<Element>(readingRoot(view).querySelectorAll(BLOCK_TASK_SELECTOR)).indexOf(li);
}
