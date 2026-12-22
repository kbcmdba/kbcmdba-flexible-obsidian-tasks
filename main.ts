// SPDX-License-Identifier: GPL-2.0-only

import {
	App,
	Editor,
	Plugin,
	PluginSettingTab,
	Setting,
	Menu,
	Notice,
	TFile,
	MarkdownView,
	type SettingDefinitionItem,
} from "obsidian";
import {
	BLOCK_TASK_SELECTOR,
	CELL_SELECTOR,
	blockTaskIndexInView,
	readingRoot,
	tableIndexInView,
} from "./readingView";

/** A table cell whose text is a task: list marker, [status] box, optional label. */
const TASK_CELL_RE = /^\s*[-*+]\s+\[(.)\]\s*(.*)$/;
/** A block-list task line in the source (any indentation). */
const TASK_LINE_RE = /^\s*[-*+]\s+\[.\]/;

/** Statuses offered in the right-click menu. Rendering supports any character. */
const MENU_STATUSES: ReadonlyArray<{ char: string; label: string }> = [
	{ char: " ", label: "To do" },
	{ char: "x", label: "Done" },
	{ char: "/", label: "In progress" },
	{ char: "-", label: "Cancelled" },
	{ char: ">", label: "Forwarded" },
	{ char: "?", label: "Question" },
	{ char: "!", label: "Important" },
];

const isDone = (c: string): boolean => c === "x" || c === "X";

/** Statuses that strike through the label (finished or abandoned work). */
const STRIKETHROUGH = new Set(["x", "X", "-", ">"]);
const isStruck = (c: string): boolean => STRIKETHROUGH.has(c);

/** The statuses the plugin plans for (its menu) plus uppercase done. */
const PLANNED = new Set([...MENU_STATUSES.map((s) => s.char), "X"]);
/**
 * The value the THEME should render for a status. Planned statuses pass through
 * so the theme draws their icon; an "unplanned"/off-book character is surfaced
 * with the Important indicator so it stands out instead of silently looking done.
 * The source file always keeps the real character - this only affects data-task.
 */
const themeTask = (c: string): string => (PLANNED.has(c) ? c : "!");

/** Human-readable status name for a hover tooltip (theme-independent fallback). */
const statusTooltip = (c: string): string => {
	const known = MENU_STATUSES.find((s) => s.char === c);
	const name = known ? known.label : isDone(c) ? "Done" : `Custom "${c}"`;
	return `Task status: ${name}`;
};

interface FlexibleTasksSettings {
	styleBlockTasks: boolean;
}
const DEFAULT_SETTINGS: FlexibleTasksSettings = {
	styleBlockTasks: true,
};

export default class FlexibleTasksPlugin extends Plugin {
	settings: FlexibleTasksSettings = DEFAULT_SETTINGS;
	private scanQueued = false;

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new FlexibleTasksSettingTab(this.app, this));

		// Obsidian hands markdown post-processors DETACHED section fragments that
		// may not contain the table, so we don't process through them. Instead we
		// use render/layout events as a trigger and scan the attached reading-view
		// containers directly.
		this.registerMarkdownPostProcessor(() => this.queueScan());
		this.registerEvent(
			this.app.workspace.on("layout-change", () => this.queueScan())
		);
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => this.queueScan())
		);
		// Editor (Live Preview / source) right-click: add a status submenu, since
		// the editor owns its context menu and our in-DOM boxes can't intercept it.
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor) =>
				this.addStatusSubmenu(menu, editor)
			)
		);
		this.app.workspace.onLayoutReady(() => this.queueScan());

		// Live Preview block tasks defer to the theme: Obsidian renders its own
		// native checkbox and stamps data-task on the .HyperMD-task-line, which the
		// checkbox theme styles. We inject nothing into the editor - setting a custom
		// status there goes through the "Checkbox choices" submenu on the editor
		// context menu (registered above).
	}

	async loadSettings() {
		const saved = (await this.loadData()) as Partial<FlexibleTasksSettings> | null;
		this.settings = { ...DEFAULT_SETTINGS, ...(saved ?? {}) };
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.queueScan();
	}

	/** Coalesce bursts of triggers into a single deferred scan. */
	private queueScan() {
		if (this.scanQueued) return;
		this.scanQueued = true;
		window.setTimeout(() => {
			this.scanQueued = false;
			this.scanReadingViews();
		}, 50);
	}

	private scanReadingViews() {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) continue;
			// Boxes render in READING view only. In the editor (Live Preview /
			// source) we leave Obsidian's native checkboxes in place and offer the
			// "Checkbox choices" submenu instead - injecting our boxes into the
			// editor's CM6 DOM is what was blocking that submenu from working.
			if (view.getMode() !== "preview") continue;

			// Task cells inside tables. Headers and already-decorated cells no
			// longer contain "- [ ] ..." text, so they simply won't match.
			readingRoot(view)
				.querySelectorAll<HTMLTableCellElement>(CELL_SELECTOR)
				.forEach((cell) => {
					const match = (cell.textContent ?? "").match(TASK_CELL_RE);
					if (!match) return;
					const table = cell.closest("table");
					if (!table) return;
					this.decorateCell(cell, match[1], (match[2] ?? "").trim(), view, table);
				});

			// Block-list tasks outside tables (opt-in).
			if (this.settings.styleBlockTasks) {
				readingRoot(view)
					.querySelectorAll<HTMLLIElement>(BLOCK_TASK_SELECTOR)
					.forEach((li) => this.decorateListItem(li, view));
			}
		}
	}

	// --- Table cells -------------------------------------------------------

	private decorateCell(
		cell: HTMLTableCellElement,
		status: string,
		label: string,
		view: MarkdownView,
		table: HTMLTableElement
	) {
		cell.empty();

		// Reproduce the task-list DOM that checkbox themes target - a
		// `ul.contains-task-list > li.task-list-item[data-task] > input.task-list-item-checkbox`
		// structure - rather than a bare <input>. A lone input only picks up a status
		// icon from themes (like Minimal) that style `input[data-task]:checked`
		// standalone; most checkbox themes key on the `li.task-list-item[data-task]`
		// ancestry, which a bare input in a <td> can't provide - so in those themes
		// every custom status collapsed to a plain checked box, losing its meaning
		// (issue #1: prism theme). Recreating the list structure lets each theme's own
		// selectors match, so Minimal keeps its icons and other themes render their
		// glyphs too. The `tot-cell-task` class marks these synthesized li's so the
		// block-task scanner skips them (they must NOT count toward its DOM index).
		const list = cell.createEl("ul", { cls: "contains-task-list tot-cell-list" });
		const wrap = list.createEl("li", {
			cls: "task-list-item tot-task tot-cell-task",
		});
		wrap.dataset.task = status;
		// is-checked mirrors Obsidian's own semantics (done only), so themes that key
		// on it don't style an in-progress/question status as finished.
		wrap.toggleClass("is-checked", isDone(status));
		if (isStruck(status)) wrap.addClass("is-struck");

		const input = wrap.createEl("input", {
			cls: "task-list-item-checkbox",
			attr: { type: "checkbox" },
		});
		this.paintCheckbox(input, status);

		// Universal safety net: even a theme that styles neither the standalone input
		// nor the list ancestry still exposes the status on hover, so it's never lost.
		wrap.title = statusTooltip(status);

		wrap.createSpan({ cls: "tot-task-label", text: label });

		// Interaction is bound to the <li>, not the <input>. Once the input lives
		// inside li.task-list-item, the active theme's checkbox styling and/or
		// Obsidian's native task handling sit over the input and swallow its
		// click/contextmenu, so a listener on the input never fires (0.9.3: menu
		// gone). The <li> is the stable, full-size target - right-clicking the box
		// OR the label opens the menu - and the input is made pointer-transparent in
		// CSS so events fall through to here. Reads the REAL char from
		// wrap.dataset.task; input.dataset.task may be theme-mapped (e.g. an
		// unplanned char shows as Important).
		wrap.addEventListener("click", (evt) => {
			evt.preventDefault();
			const current = wrap.dataset.task ?? " ";
			const next = isDone(current) ? " " : "x";
			void this.writeCellStatus(view, table, cell, next, wrap, input);
		});
		wrap.addEventListener("contextmenu", (evt) =>
			this.showStatusMenu(evt, wrap.dataset.task ?? " ", (char) => {
				void this.writeCellStatus(view, table, cell, char, wrap, input);
			})
		);
	}

	// --- Block-list tasks --------------------------------------------------

	private decorateListItem(li: HTMLLIElement, view: MarkdownView) {
		if (li.hasClass("tot-wired")) return;
		const input = li.querySelector<HTMLInputElement>(
			":scope > input.task-list-item-checkbox"
		);
		if (!input) return;
		li.addClass("tot-wired");

		// Surface an unplanned/off-book status via the Important indicator instead of
		// letting it fall through to the theme's plain "checked" look (which reads as
		// done). Display only - Obsidian's native toggle writes from the source line,
		// not this attribute, so the real character is untouched.
		const raw = li.getAttribute("data-task") || " ";
		const mapped = themeTask(raw);
		if (mapped !== raw) {
			li.setAttribute("data-task", mapped);
			input.setAttribute("data-task", mapped);
		}

		// Defer rendering to the theme: keep Obsidian's native (themed) checkbox and
		// its native left-click toggle, and only add a right-click status menu for
		// custom statuses. We used to replace the checkbox with our own box, but on
		// foldable parent items the collapse affordance overlays that box and
		// swallows every pointer event, so parent tasks couldn't be clicked or
		// right-clicked at all. The native checkbox has no such problem.
		input.addEventListener("contextmenu", (evt) =>
			this.showStatusMenu(evt, li.getAttribute("data-task") || " ", (char) => {
				void this.writeBlockStatus(view, li, char);
			})
		);
	}

	// --- Shared helpers ----------------------------------------------------

	/**
	 * Set a native checkbox to reflect a status so the THEME renders the icon.
	 * To-do is unchecked with no data-task; every other status is checked and
	 * carries data-task="<char>" (what theme selectors key off).
	 */
	paintCheckbox(input: HTMLInputElement, status: string) {
		const todo = status === " ";
		input.checked = !todo;
		if (todo) delete input.dataset.task;
		else input.dataset.task = themeTask(status);
	}

	showStatusMenu(
		evt: MouseEvent,
		current: string,
		onPick: (char: string) => void
	) {
		evt.preventDefault();
		evt.stopPropagation();
		const menu = new Menu();
		for (const s of MENU_STATUSES) {
			menu.addItem((item) =>
				item
					.setTitle(`${s.label}  [${s.char}]`)
					.setChecked(current === s.char)
					.onClick(() => onPick(s.char))
			);
		}
		menu.showAtMouseEvent(evt);
	}

	/**
	 * Add a "Checkbox choices" submenu to the editor context menu (Live Preview /
	 * source), targeting the [status] marker nearest the click position.
	 */
	private addStatusSubmenu(menu: Menu, editor: Editor) {
		const cursor = editor.getCursor();
		const line = editor.getLine(cursor.line);
		// Only offer on task-ish lines (a block task, or a table row with a marker).
		if (!TASK_LINE_RE.test(line) && !line.includes("|")) return;
		const target = this.findMarkerNear(line, cursor.ch);
		if (!target) return;

		menu.addItem((item) => {
			item.setTitle("Checkbox choices");
			const sub = (
				item as unknown as { setSubmenu: () => Menu }
			).setSubmenu();
			for (const s of MENU_STATUSES) {
				sub.addItem((sub_item) =>
					sub_item
						.setTitle(`${s.label}  [${s.char}]`)
						.setChecked(target.char === s.char)
						.onClick(() =>
							editor.replaceRange(
								`[${s.char}]`,
								{ line: cursor.line, ch: target.start },
								{ line: cursor.line, ch: target.start + 3 }
							)
						)
				);
			}
		});
	}

	/** Find the [x]-style marker nearest column `ch` on a line. */
	private findMarkerNear(
		line: string,
		ch: number
	): { start: number; char: string } | null {
		const re = /\[(.)\]/g;
		let best: { start: number; char: string } | null = null;
		let bestDist = Infinity;
		let m: RegExpExecArray | null;
		while ((m = re.exec(line)) !== null) {
			const dist = Math.abs(ch - (m.index + 1));
			if (dist < bestDist) {
				bestDist = dist;
				best = { start: m.index, char: m[1] };
			}
		}
		return best;
	}

	// --- Write-back --------------------------------------------------------

	/**
	 * Rewrite a table cell's [status] marker in source. Maps DOM position:
	 * table index in the view -> block; DOM row r -> blockStart + (r ? r+1 : 0)
	 * (the +1 skips the :--- delimiter row); DOM column c -> c-th pipe field.
	 */
	private async writeCellStatus(
		view: MarkdownView,
		table: HTMLTableElement,
		cell: HTMLTableCellElement,
		newChar: string,
		wrap: HTMLElement,
		input: HTMLInputElement
	) {
		const file = view.file;
		if (!(file instanceof TFile)) return;

		const row = cell.parentElement as HTMLTableRowElement | null;
		if (!row) return;
		const rowIndex = row.rowIndex;
		const colIndex = cell.cellIndex;

		const tableIndex = tableIndexInView(view, table);
		if (tableIndex < 0) return;

		// vault.process is an atomic read-modify-write (no read/modify race).
		let changed = false;
		await this.app.vault.process(file, (content) => {
			const lines = content.split("\n");
			const blocks = this.findTableBlocks(lines);
			if (tableIndex >= blocks.length) {
				new Notice("Flexible Tasks: couldn't map the table to the source.");
				return content;
			}
			const srcLineNo = blocks[tableIndex] + (rowIndex === 0 ? 0 : rowIndex + 1);
			if (srcLineNo < 0 || srcLineNo >= lines.length) return content;

			const rewritten = this.rewriteCellStatus(lines[srcLineNo], colIndex, newChar);
			if (rewritten === null || rewritten === lines[srcLineNo]) return content;
			lines[srcLineNo] = rewritten;
			changed = true;
			return lines.join("\n");
		});

		// Repaint optimistically on success; Obsidian also re-renders off the new
		// source (which re-runs decorateCell), so this just avoids any flash.
		if (changed) {
			wrap.dataset.task = newChar;
			wrap.toggleClass("is-checked", isDone(newChar));
			wrap.toggleClass("is-struck", isStruck(newChar));
			wrap.title = statusTooltip(newChar);
			this.paintCheckbox(input, newChar);
		}
	}

	/**
	 * Rewrite a block-list task's [status] marker. The k-th `li.task-list-item`
	 * in the view maps to the k-th block-task line in the source (table task
	 * lines start with "|" and don't match, so the two lists stay in sync).
	 */
	private async writeBlockStatus(
		view: MarkdownView,
		li: HTMLLIElement,
		newChar: string
	) {
		const file = view.file;
		if (!(file instanceof TFile)) return;

		// Shares scanReadingViews' selector, so the k-th DOM task stays aligned
		// with the k-th block-task line in the source.
		const index = blockTaskIndexInView(view, li);
		if (index < 0) return;

		// vault.process is an atomic read-modify-write (no read/modify race).
		await this.app.vault.process(file, (content) => {
			const lines = content.split("\n");
			let seen = -1;
			let target = -1;
			for (let i = 0; i < lines.length; i++) {
				if (TASK_LINE_RE.test(lines[i])) {
					seen++;
					if (seen === index) {
						target = i;
						break;
					}
				}
			}
			if (target < 0) {
				new Notice("Flexible Tasks: couldn't map the task to the source.");
				return content;
			}
			const rewritten = lines[target].replace(/\[.\]/, `[${newChar}]`);
			if (rewritten === lines[target]) return content;
			// Rendering is the theme's job now; Obsidian re-renders off the new
			// source, so we don't repaint anything ourselves.
			lines[target] = rewritten;
			return lines.join("\n");
		});
	}

	/** Return the starting line index (header row) of each Markdown table block. */
	private findTableBlocks(lines: string[]): number[] {
		const starts: number[] = [];
		const isDelim = (s: string) => /^[\s|:-]+$/.test(s) && s.includes("-");
		for (let i = 0; i + 1 < lines.length; i++) {
			if (lines[i].includes("|") && isDelim(lines[i + 1])) starts.push(i);
		}
		return starts;
	}

	private rewriteCellStatus(
		line: string,
		colIndex: number,
		newChar: string
	): string | null {
		const parts = line.split("|");
		const hasLeading = parts.length > 0 && parts[0].trim() === "";
		const target = (hasLeading ? 1 : 0) + colIndex;
		if (target < 0 || target >= parts.length) return null;
		const field = parts[target];
		const replaced = field.replace(/\[.\]/, `[${newChar}]`);
		if (replaced === field) return null;
		parts[target] = replaced;
		return parts.join("|");
	}
}

class FlexibleTasksSettingTab extends PluginSettingTab {
	plugin: FlexibleTasksPlugin;

	constructor(app: App, plugin: FlexibleTasksPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	// Declarative settings (Obsidian 1.13+): the settings show up in Obsidian's
	// settings search. On older versions this is ignored and display() runs.
	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: "Style block-list tasks too",
				desc: "Also add the right-click status menu to ordinary (non-table) list tasks in Reading view.",
				control: {
					type: "toggle",
					key: "styleBlockTasks",
					defaultValue: DEFAULT_SETTINGS.styleBlockTasks,
				},
			},
		];
	}

	getControlValue(key: string): unknown {
		if (key === "styleBlockTasks") return this.plugin.settings.styleBlockTasks;
		return undefined;
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (key === "styleBlockTasks") {
			this.plugin.settings.styleBlockTasks = Boolean(value);
			await this.plugin.saveSettings();
		}
	}

	// Fallback for Obsidian < 1.13, where the declarative API above is unavailable.
	display() {
		const { containerEl } = this;
		containerEl.empty();
		new Setting(containerEl)
			.setName("Style block-list tasks too")
			.setDesc(
				"Also add the right-click status menu to ordinary (non-table) list tasks in Reading view."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.styleBlockTasks)
					.onChange(async (value) => {
						this.plugin.settings.styleBlockTasks = value;
						await this.plugin.saveSettings();
					})
			);
	}
}
