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
const READING_LINK = "a.internal-link[data-href], a.internal-link[href], a.external-link[href]";
const EDITOR_LINK = ".cm-hmd-internal-link, .cm-link, .cm-url, .cm-autolink, " + READING_LINK;
const LIVE_TABLE = ".cm-table-widget table";
const REFRESH = StateEffect.define();
const WEB_TOKENS = new RegExp([
  /(?<literal>\x60+)(?!\x60).*?\k<literal>(?!\x60)/,
  /!?\[\[[^\]\n]*\]\]/,
  /(?<image>!)?\[(?:\\.|[^\[\]\\]|\[[^\[\]]*\])*\]\(\s*(?:<(?<angled>https?:\/\/[^<>\s]+)>|(?<destination>https?:\/\/(?:\\.|[^\s()<>\\]|\([^()\s<>]*\))+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/,
  /<(?<autolink>https?:\/\/[^<>\s]+)>/,
  /(?<bare>https?:\/\/[^\s<>\x60"|\[\]]+)/,
].map((pattern) => pattern.source).join("|"), "gi");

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

function targetKey(target, web = false) {
  const unescaped = target.trim().replace(/\\([|()[\]])/g, "$1");
  if (web) {
    try {
      const url = new URL(unescaped.replace(/&amp;/gi, "&"));
      return url.protocol === "http:" || url.protocol === "https:" ? "web:" + url.href : null;
    } catch {
      return null;
    }
  }
  try {
    return "internal:" + decodeURIComponent(unescaped).normalize("NFC");
  } catch {
    return "internal:" + unescaped.normalize("NFC");
  }
}

function groupByTarget(items, getTarget) {
  const groups = new Map();
  for (const item of items) {
    const target = getTarget(item);
    if (target === null) continue;
    const group = groups.get(target);
    if (group) group.push(item);
    else groups.set(target, [item]);
  }
  return groups;
}

function trimBareUrl(url) {
  const opens = (url.match(/\(/g) ?? []).length;
  let extra = (url.match(/\)/g) ?? []).length - opens;
  url = url.replace(/[.,;:!?]+$/, "");
  while (extra > 0 && url.endsWith(")")) {
    url = url.slice(0, -1).replace(/[.,;:!?]+$/, "");
    extra--;
  }
  return url;
}

function webReferences(text, sections) {
  if (!/https?:\/\//i.test(text)) return [];
  const links = [];
  const excluded = new Set();
  for (const { type, position } of sections) {
    if (type !== "code" && type !== "yaml") continue;
    for (let line = position.start.line; line <= position.end.line; line++) excluded.add(line);
  }
  // Preserve character positions while hiding comment contents.
  const visible = text.replace(/<!--[\s\S]*?-->|%%[\s\S]*?%%/g,
    (comment) => comment.replace(/[^\r\n]/g, " "));
  const lines = visible.split(/\r?\n/);
  for (const [line, content] of lines.entries()) {
    if (!excluded.has(line)) {
      for (const match of content.matchAll(WEB_TOKENS)) {
        const { image, angled, destination, autolink, bare } = match.groups;
        const url = angled ?? destination ?? autolink ?? (bare && trimBareUrl(bare));
        const start = match.index;
        if (!url || image || (start > 0 && content[start - 1] === "\\")
          || (bare && /[=\w"'\/]/.test(content[start - 1] ?? ""))) continue;
        if (!targetKey(url, true)) continue;
        const original = bare ? url : match[0];
        const end = start + original.length;
        links.push({ link: url, original, web: true, position: {
          start: { line, col: start },
          end: { line, col: end },
        } });
      }
    }
  }
  return links;
}

function linkIndex(cache, text) {
  const ordinals = new Map();
  const sections = cache.sections ?? [];
  const ordered = [...(cache.links ?? []), ...webReferences(text, sections)].sort(
    (first, second) => first.position.start.line - second.position.start.line
      || first.position.start.col - second.position.start.col,
  );
  const byKey = new Map();
  const links = ordered.map((reference) => {
    const ordinal = ordinals.get(reference.original) ?? 0;
    ordinals.set(reference.original, ordinal + 1);
    const key = JSON.stringify(reference.web
      ? ["web", reference.original, ordinal]
      : [reference.original, ordinal]);
    const link = { key, reference };
    byKey.set(key, link);
    return link;
  });
  const tables = sections.filter((section) => section.type === "table");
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
  const references = groupByTarget(inSection,
    ({ reference }) => targetKey(reference.link, reference.web));
  const rendered = groupByTarget(
    anchors, (anchor) => targetKey(
      anchor.getAttribute("data-href") || anchor.getAttribute("href"),
      anchor.classList.contains("external-link"),
    ),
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

  pairs() {
    const section = this.context.getSectionInfo(this.containerEl);
    return section
      ? renderedLinkPairs(this.containerEl, this.plugin.indexFor(this.path, section.text),
        section.lineStart, section.lineEnd)
      : [];
  }

  click(event) {
    if (!activatedLink(event)) return;
    const anchor = event.target?.closest?.(READING_LINK);
    if (!anchor || !this.containerEl.contains(anchor)) return;
    const pair = this.pairs().find(([element]) => element === anchor);
    if (pair) this.plugin.remember(this.path, pair[1]);
  }

  refresh() {
    this.clear();
    const key = this.plugin.lastByNote.get(this.path);
    if (!key) return;
    const pair = this.pairs().find(([, occurrence]) => occurrence === key);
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
    const link = key ? this.plugin.indexFor(path, this.view.state.doc).byKey.get(key) : null;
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
    const index = key ? this.plugin.indexFor(path, this.view.state.doc) : null;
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
    const { doc } = view.state;
    const index = this.plugin.indexFor(path, doc);
    const table = element.closest(LIVE_TABLE);
    if (table && element.matches(READING_LINK)) {
      const pair = this.tablePairs(table, index).find(([anchor]) => anchor === element);
      if (pair) this.plugin.remember(path, pair[1]);
      return;
    }
    const position = view.posAtDOM(element);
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
      .setDesc("最後にクリックした内部リンクまたは HTTP・HTTPS リンクに適用します。")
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
    this.indexes = new Map();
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
    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      this.indexes.delete(file.path);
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

  indexFor(path, document) {
    const cache = this.app.metadataCache.getCache(path);
    const previous = this.indexes.get(path);
    if (previous?.cache === cache && previous?.document === document) return previous.index;
    const text = typeof document === "string" ? document : document.toString();
    const index = previous?.cache === cache && previous?.text === text
      ? previous.index
      : linkIndex(cache ?? {}, text);
    // Bound the number of note bodies retained for fast redraws.
    this.indexes.delete(path);
    this.indexes.set(path, { cache, document, text, index });
    if (this.indexes.size > 16) this.indexes.delete(this.indexes.keys().next().value);
    return index;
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
