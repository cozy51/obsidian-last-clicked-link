"use strict";

const {
  MarkdownRenderChild,
  MarkdownView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  editorInfoField,
  editorLivePreviewField,
} = require("obsidian");
const { StateEffect } = require("@codemirror/state");
const { Decoration, ViewPlugin } = require("@codemirror/view");

const DEFAULT_COLOR = "#ffeb3b";
const HIGHLIGHT = "last-clicked-link-highlight";
const READING_LINK = "a.internal-link[data-href], a.internal-link[href]";
const EDITOR_LINK = ".cm-hmd-internal-link, .cm-link, .cm-url, a.internal-link";
const LIVE_TABLE = ".cm-table-widget table";
const REFRESH = StateEffect.define();

function discardHighlight(element) {
  element.classList.remove(HIGHLIGHT);
  element.style.removeProperty("--last-clicked-link-color");
  element.style.removeProperty("--last-clicked-link-text");
}

function applyHighlight(element, colors) {
  element.classList.add(HIGHLIGHT);
  for (const [property, value] of Object.entries(colors)) {
    element.style.setProperty(property, value);
  }
}

function colorAttributes(color) {
  const rgb = [1, 3, 5].map((index) => {
    const channel = parseInt(color.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  return {
    "--last-clicked-link-color": color,
    "--last-clicked-link-text": luminance > 0.179 ? "#000000" : "#ffffff",
  };
}

function activatedLink(event) {
  return (event.type === "click" && event.button === 0)
    || (event.type === "auxclick" && event.button === 1);
}

function targetKey(target) {
  const unescaped = target.trim().replace(/\\([|()[\]])/g, "$1");
  try {
    return decodeURIComponent(unescaped).normalize("NFC");
  } catch {
    return unescaped.normalize("NFC");
  }
}

function groupByTarget(items, getTarget) {
  const groups = new Map();
  for (const item of items) {
    const target = targetKey(getTarget(item));
    const group = groups.get(target);
    if (group) group.push(item);
    else groups.set(target, [item]);
  }
  return groups;
}

function linkIndex(cache) {
  const ordinals = new Map();
  const ordered = [...(cache.links ?? [])].sort(
    (first, second) => first.position.start.offset - second.position.start.offset,
  );
  const byKey = new Map();
  const links = ordered.map((reference) => {
    const ordinal = ordinals.get(reference.original) ?? 0;
    ordinals.set(reference.original, ordinal + 1);
    const key = JSON.stringify([reference.original, ordinal]);
    const link = { key, reference };
    byKey.set(key, link);
    return link;
  });
  const tables = (cache.sections ?? []).filter((section) => section.type === "table");
  return { links, byKey, tables };
}

function renderedLinkPairs(element, index, lineStart, lineEnd) {
  const anchors = [...element.querySelectorAll(READING_LINK)].filter(
    (anchor) => !anchor.closest(".internal-embed, .metadata-container, .footnote-backref"),
  );
  const inSection = index.links.filter(({ reference }) => {
    const line = reference.position.start.line;
    return line >= lineStart && line <= lineEnd;
  });
  const references = groupByTarget(inSection, ({ reference }) => reference.link);
  const rendered = groupByTarget(
    anchors, (anchor) => anchor.getAttribute("data-href") || anchor.getAttribute("href"),
  );
  const pairs = [];
  for (const [target, group] of rendered) {
    const matches = references.get(target);
    // Count equality preserves the clicked occurrence even for identical aliases.
    if (matches?.length !== group.length) continue;
    group.forEach((anchor, position) => pairs.push([anchor, matches[position].key]));
  }
  return pairs;
}

function locate(doc, reference) {
  const { start, end } = reference.position;
  if (start.line >= doc.lines || end.line >= doc.lines) return null;
  const startLine = doc.line(start.line + 1);
  const endLine = doc.line(end.line + 1);
  if (start.col > startLine.length || end.col > endLine.length) return null;
  const from = startLine.from + start.col;
  const to = endLine.from + end.col;
  // Obsidian's metadata cache can briefly trail the editor after an edit.
  if (to <= from || doc.sliceString(from, to) !== reference.original.replace(/\r\n/g, "\n")) {
    return null;
  }
  return { from, to };
}

class ReadingSection extends MarkdownRenderChild {
  constructor(element, context, plugin) {
    super(element);
    this.context = context;
    this.path = context.sourcePath;
    this.plugin = plugin;
    this.click = this.click.bind(this);
    this.highlighted = null;
  }

  onload() {
    this.plugin.sections.add(this);
    this.registerDomEvent(this.containerEl, "click", this.click, true);
    this.registerDomEvent(this.containerEl, "auxclick", this.click, true);
    this.refresh();
  }

  onunload() {
    this.clear();
    this.plugin.sections.delete(this);
  }

  clear() {
    if (this.highlighted) discardHighlight(this.highlighted);
    this.highlighted = null;
  }

  pairs(index) {
    const section = this.context.getSectionInfo(this.containerEl);
    return section
      ? renderedLinkPairs(this.containerEl, index, section.lineStart, section.lineEnd)
      : [];
  }

  click(event) {
    if (!activatedLink(event)) return;
    const anchor = event.target?.closest?.(READING_LINK);
    if (!anchor || !this.containerEl.contains(anchor)) return;
    const index = this.plugin.indexFor(this.path);
    if (!index) return;
    const pair = this.pairs(index).find(([element]) => element === anchor);
    if (pair) this.plugin.remember(this.path, pair[1]);
  }

  refresh() {
    this.clear();
    const key = this.plugin.lastByNote.get(this.path);
    const index = key ? this.plugin.indexFor(this.path) : null;
    if (!index?.byKey.has(key)) return;
    const pair = this.pairs(index).find(([, occurrence]) => occurrence === key);
    if (!pair) return;
    this.highlighted = pair[0];
    applyHighlight(this.highlighted, this.plugin.colors);
  }
}

class LiveEditor {
  constructor(view, plugin) {
    this.view = view;
    this.plugin = plugin;
    this.click = this.click.bind(this);
    this.decorations = this.getDecorations();
    view.dom.addEventListener("click", this.click, true);
    view.dom.addEventListener("auxclick", this.click, true);
    this.tableObserver = new view.dom.ownerDocument.defaultView.MutationObserver(
      () => this.refreshTable(),
    );
    this.tableObserver.observe(view.contentDOM, { childList: true, subtree: true });
    plugin.editors.add(this);
    this.refreshTable();
  }

  destroy() {
    this.view.dom.removeEventListener("click", this.click, true);
    this.view.dom.removeEventListener("auxclick", this.click, true);
    this.tableObserver.disconnect();
    if (this.tableHighlight) discardHighlight(this.tableHighlight);
    this.plugin.editors.delete(this);
  }

  filePath(state = this.view.state) {
    if (!state.field(editorLivePreviewField, false)) return null;
    return state.field(editorInfoField, false)?.file?.path ?? null;
  }

  getDecorations() {
    const path = this.filePath();
    const key = this.plugin.lastByNote.get(path);
    const link = key ? this.plugin.indexFor(path)?.byKey.get(key) : null;
    const range = link ? locate(this.view.state.doc, link.reference) : null;
    if (!range) return Decoration.none;
    const style = Object.entries(this.plugin.colors)
      .map(([property, value]) => `${property}: ${value}`).join("; ");
    const mark = Decoration.mark({ class: HIGHLIGHT, attributes: { style } });
    return Decoration.set([mark.range(range.from, range.to)]);
  }

  update(update) {
    if (update.docChanged
      || this.filePath(update.startState) !== this.filePath(update.state)
      || update.transactions.some((transaction) =>
        transaction.effects.some((effect) => effect.is(REFRESH)))) {
      this.decorations = this.getDecorations();
      queueMicrotask(() => {
        if (this.plugin.editors.has(this)) this.refreshTable();
      });
    }
  }

  tablePairs(table, index) {
    const { view } = this;
    const from = view.posAtDOM(table);
    const line = view.state.doc.lineAt(from).number - 1;
    const section = index.tables.find((table) => table.position.start.line === line);
    if (!section) return [];
    return renderedLinkPairs(table, index, line, section.position.end.line);
  }

  refreshTable() {
    const path = this.filePath();
    const key = this.plugin.lastByNote.get(path);
    const index = key ? this.plugin.indexFor(path) : null;
    const link = index?.byKey.get(key);
    let next = null;
    if (link) {
      const line = link.reference.position.start.line;
      const section = index.tables.find(({ position }) =>
        position.start.line <= line && line <= position.end.line);
      if (section) {
        for (const table of this.view.contentDOM.querySelectorAll(LIVE_TABLE)) {
          const pair = this.tablePairs(table, index).find(([, occurrence]) => occurrence === key);
          if (pair) {
            next = pair[0];
            break;
          }
        }
      }
    }
    if (this.tableHighlight && next !== this.tableHighlight) discardHighlight(this.tableHighlight);
    this.tableHighlight = next;
    if (next) applyHighlight(next, this.plugin.colors);
  }

  click(event) {
    if (!activatedLink(event)) return;
    const { view } = this;
    const path = this.filePath();
    const element = event.target?.closest?.(EDITOR_LINK);
    if (!path || !element || !view.contentDOM.contains(element)) return;
    const index = this.plugin.indexFor(path);
    if (!index) return;
    const table = element.closest(LIVE_TABLE);
    if (table && element.matches(READING_LINK)) {
      const pair = this.tablePairs(table, index).find(([anchor]) => anchor === element);
      if (pair) this.plugin.remember(path, pair[1]);
      return;
    }
    const position = view.posAtDOM(element);
    const { doc } = view.state;
    const line = doc.lineAt(position).number - 1;
    for (const { key, reference } of index.links) {
      if (reference.position.start.line > line) break;
      if (reference.position.end.line < line) continue;
      const range = locate(doc, reference);
      if (range && range.from <= position && position < range.to) {
        this.plugin.remember(path, key);
        return;
      }
    }
  }
}

class LastClickedLinkSettings extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  display() {
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName("ハイライトの背景色")
      .setDesc("最後にクリックした内部リンクに適用します。")
      .addColorPicker((picker) =>
        picker.setValue(this.plugin.color).onChange((color) => this.plugin.setColor(color)))
      .addExtraButton((button) => button.setIcon("rotate-ccw").setTooltip("既定の黄色に戻す")
        .onClick(() => {
          this.plugin.setColor(DEFAULT_COLOR);
          this.display();
        }));
  }
}

module.exports = class LastClickedLink extends Plugin {
  async onload() {
    const data = await this.loadData();
    this.color = /^#[0-9a-f]{6}$/i.test(data?.color) ? data.color : DEFAULT_COLOR;
    this.colors = colorAttributes(this.color);
    this.lastByNote = new Map(Object.entries(data?.lastByNote ?? {})
      .filter(([, key]) => typeof key === "string"));
    this.indexes = new WeakMap();
    this.sections = new Set();
    this.editors = new Set();
    this.saveQueue = Promise.resolve();

    const plugin = this;
    this.registerEditorExtension(ViewPlugin.define((view) => new LiveEditor(view, plugin), {
      decorations: (extension) => extension.decorations,
    }));
    this.registerMarkdownPostProcessor((element, context) => {
      if (element.querySelector(READING_LINK)) {
        context.addChild(new ReadingSection(element, context, this));
      }
    });
    this.registerEvent(this.app.metadataCache.on("changed", (file, _data, cache) => {
      this.indexes.delete(cache);
      this.refresh(file.path);
    }));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.refresh()));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      let moved = false;
      for (const [path, key] of [...this.lastByNote]) {
        if (path !== oldPath && !path.startsWith(`${oldPath}/`)) continue;
        this.lastByNote.delete(path);
        this.lastByNote.set(file.path + path.slice(oldPath.length), key);
        moved = true;
      }
      if (!moved) return;
      for (const section of this.sections) {
        const path = section.path;
        if (path === oldPath || path.startsWith(`${oldPath}/`)) {
          section.path = file.path + path.slice(oldPath.length);
        }
      }
      this.persist();
      this.refresh();
    }));
    this.addSettingTab(new LastClickedLinkSettings(this));
    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
        if (!(leaf.view instanceof MarkdownView) || leaf.view.getMode() !== "preview") continue;
        const preview = leaf.view.previewMode;
        // An already rendered note may predate registration of the post processor.
        // Let views that are still opening complete their initial render normally.
        if (preview.containerEl.querySelector(READING_LINK)
          && ![...this.sections].some((section) => preview.containerEl.contains(section.containerEl))) {
          preview.rerender(true);
        }
      }
      this.refresh();
    });
  }

  onunload() {
    this.unloaded = true;
    for (const section of this.sections) section.unload();
  }

  indexFor(path) {
    const cache = this.app.metadataCache.getCache(path);
    if (!cache) return null;
    if (!this.indexes.has(cache)) this.indexes.set(cache, linkIndex(cache));
    return this.indexes.get(cache);
  }

  remember(path, key) {
    if (this.lastByNote.get(path) === key) return;
    this.lastByNote.set(path, key);
    this.persist();
    this.refresh(path);
  }

  setColor(color) {
    this.color = color;
    this.colors = colorAttributes(color);
    this.persist();
    this.refresh();
  }

  refresh(path) {
    if (this.unloaded) return;
    for (const section of this.sections) {
      if (!path || section.path === path) section.refresh();
    }
    // A click can happen while CodeMirror is handling an input transaction.
    if (!this.editorRefreshQueued) {
      this.editorRefreshQueued = true;
      queueMicrotask(() => {
        this.editorRefreshQueued = false;
        if (this.unloaded) return;
        for (const editor of this.editors) {
          editor.view.dispatch({ effects: REFRESH.of(null) });
        }
      });
    }
  }

  persist() {
    const data = { color: this.color, lastByNote: Object.fromEntries(this.lastByNote) };
    this.saveQueue = this.saveQueue.then(() => this.saveData(data)).catch((error) => {
      console.error("Last Clicked Link: could not save data", error);
      new Notice("Last Clicked Link の履歴または色設定を保存できませんでした。");
    });
  }
};
