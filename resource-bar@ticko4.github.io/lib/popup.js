// Dropdown content: header with load/uptime and a grid of cards (CPU,
// memory, network, GPU with history graphs) plus a card listing every disk.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {gettext as _, ngettext, pgettext} from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    categoryOf, diskUtilKey, fmt, formatBytes, formatDuration, formatRate, formatUsage, gradientFactor,
} from './stats.js';
import {mountName} from './mounts.js';
import {graphBaseColor, mixColors, toCss, withAlpha} from './color.js';
import {CoreGauges, Gauge, Graph, iconFor} from './widgets.js';

const VERTICAL = Clutter.Orientation.VERTICAL;

class Card {
    constructor(title, icon, extensionPath) {
        this.actor = new St.BoxLayout({
            orientation: VERTICAL,
            style_class: 'resource-bar-card',
            x_expand: true,
        });

        const header = new St.BoxLayout({style_class: 'resource-bar-card-header'});
        this.header = header;
        this.icon = new St.Icon({
            gicon: iconFor(extensionPath, icon),
            style_class: 'resource-bar-card-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.title = new St.Label({
            text: title,
            style_class: 'resource-bar-card-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.value = new St.Label({
            text: '--',
            style_class: 'resource-bar-card-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this.icon);
        header.add_child(this.title);
        header.add_child(this.value);
        this.actor.add_child(header);

        this.lines = [0, 1].map(() => {
            const l = new St.Label({style_class: 'resource-bar-card-sub', opacity: 190});
            this.actor.add_child(l);
            return l;
        });
    }

    addGraph() {
        // Cards in a grid row share its height; anchoring the graph to the
        // bottom lines up graphs whose cards have different amounts of text.
        this.graph = new Graph({
            style_class: 'resource-bar-card-graph',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.END,
        });
        this.actor.add_child(this.graph);
    }

    // Puts a control right after the title; the control takes the free space
    // but stays left-aligned, so the value keeps its place on the right.
    addHeaderControl(widget) {
        this.title.x_expand = false;
        widget.x_expand = true;
        widget.x_align = Clutter.ActorAlign.START;
        widget.y_align = Clutter.ActorAlign.CENTER;
        this.header.insert_child_above(widget, this.title);
    }

    addList() {
        this.list = new St.BoxLayout({orientation: VERTICAL, style_class: 'resource-bar-disk-list'});
        this.actor.add_child(this.list);
    }

    addCores() {
        this.cores = new CoreGauges('resource-bar-card-cores');
        this.cores.x_align = Clutter.ActorAlign.START;
        this.actor.add_child(this.cores);
    }

    setLines(a, b = '') {
        this.lines[0].text = a;
        this.lines[0].visible = a !== '';
        this.lines[1].text = b;
        this.lines[1].visible = b !== '';
    }

    setAccent(color, background) {
        const css = toCss(color);
        if (this._accent !== css) {
            this._accent = css;
            this.icon.set_style(`color: ${css};`);
            this.value.set_style(`color: ${css};`);
        }
        const bg = toCss(background);
        if (this._bg !== bg) {
            this._bg = bg;
            this.actor.set_style(`background-color: ${bg};`);
        }
    }

    destroy() {
        this.actor.destroy();
        this.actor = null;
        this.header = null;
        this.icon = null;
        this.title = null;
        this.value = null;
        this.lines = null;
        this.graph = null;
        this.list = null;
        this.cores = null;
    }
}

// Two-option pill switch ("Ocupação | Utilização").
class Segmented {
    constructor(options, onPick) {
        this.actor = new St.BoxLayout({style_class: 'resource-bar-seg'});
        this._buttons = options.map(([value, label]) => {
            const button = new St.Button({
                label,
                style_class: 'resource-bar-seg-btn',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            button.connect('clicked', () => onPick(value));
            this.actor.add_child(button);
            return [value, button];
        });
    }

    setActive(value) {
        for (const [v, button] of this._buttons) {
            if (v === value) {
                button.add_style_class_name('active');
                button.opacity = 255;
            } else {
                button.remove_style_class_name('active');
                button.opacity = 170;
            }
        }
    }

    destroy() {
        this.actor.destroy();
        this.actor = null;
        this._buttons = null;
    }
}

// One line per disk: name, bar, percentage and details. In "space" mode the
// bar is the used space; in "activity" mode it is the time the disk spent
// reading or writing (like iostat %util), with read/write speeds.
class DiskRow {
    // Every column but the bar has a fixed width (see stylesheet), so the bar
    // is the same length in every row and both modes, whatever the numbers.
    constructor() {
        const label = (style, params = {}) => new St.Label({
            style_class: style,
            y_align: Clutter.ActorAlign.CENTER,
            ...params,
        });
        this.actor = new St.BoxLayout({style_class: 'resource-bar-disk-row', x_expand: true});
        this.name = label('resource-bar-disk-name');
        // Same column, one at a time: the usage bar (Ocupação) or the
        // activity history graph (Utilização).
        this.bar = new Gauge({styleClass: 'resource-bar-disk-bar', horizontal: true});
        this.bar.x_expand = true;
        this.graph = new Graph({style_class: 'resource-bar-disk-graph', x_expand: true, visible: false});
        this.pct = label('resource-bar-disk-pct');

        // Details column: "used / total" in Ocupação, or read and write
        // speeds in two right-aligned sub-columns in Utilização.
        this.details = new St.BoxLayout({style_class: 'resource-bar-disk-details', opacity: 190});
        this.usage = label('resource-bar-disk-usage', {x_expand: true});
        this.read = label('resource-bar-disk-rate');
        this.write = label('resource-bar-disk-rate');
        for (const child of [this.usage, this.read, this.write])
            this.details.add_child(child);

        for (const child of [this.name, this.bar, this.graph, this.pct, this.details])
            this.actor.add_child(child);
    }

    update(disk, color, animMs = 0) {
        this._showRates(false);
        this.bar.show();
        this.graph.hide();
        this.usage.text = formatUsage(disk.used, disk.used + disk.avail);
        this._set(disk.path, disk.pct, color, animMs);
    }

    // history: {values (0..1), count, size}; graphColor/background tint the graph.
    updateActivity(path, io, color, {history, graphColor, background}, animMs = 0) {
        this._showRates(true);
        this.bar.hide();
        this.graph.show();
        const rate = v => formatRate(v, {unit: 'auto'});
        this.read.text = io ? `↓ ${rate(io.read)}` : '↓ --';
        this.write.text = io ? `↑ ${rate(io.write)}` : '↑ --';
        this.graph.setSeries([{values: history.values, color: graphColor, count: history.count, size: history.size}],
            background, animMs);
        this._set(path, io ? io.util : null, color, animMs);
    }

    _showRates(rates) {
        this.usage.visible = !rates;
        this.read.visible = rates;
        this.write.visible = rates;
    }

    _set(path, pct, color, animMs) {
        this.name.text = mountName(path);
        this.pct.text = pct === null ? '--' : `${Math.round(pct)}%`;
        this.pct.set_style(`color: ${toCss(color)};`);
        this.bar.setColor(color);
        this.bar.setProgress((pct ?? 0) / 100, animMs);
    }

    destroy() {
        this.actor.destroy();
        this.actor = null;
        this.name = null;
        this.bar = null;
        this.graph = null;
        this.pct = null;
        this.details = null;
        this.usage = null;
        this.read = null;
        this.write = null;
    }
}

// One line per process: icon and name of its app when it has a window
// (otherwise its command name and a generic icon), CPU share and memory.
// The column the list is sorted by is bold.
class ProcessRow {
    constructor() {
        const label = (style, params = {}) => new St.Label({
            style_class: style,
            y_align: Clutter.ActorAlign.CENTER,
            ...params,
        });
        this.actor = new St.BoxLayout({style_class: 'resource-bar-proc-row', x_expand: true});
        this.icon = new St.Icon({style_class: 'resource-bar-proc-icon', y_align: Clutter.ActorAlign.CENTER});
        this.name = label('resource-bar-proc-name', {x_expand: true});
        this.cpu = label('resource-bar-proc-cpu');
        this.mem = label('resource-bar-proc-mem');
        for (const child of [this.icon, this.name, this.cpu, this.mem])
            this.actor.add_child(child);
        this._iconKey = null;
    }

    // Same row with placeholder content while the first reading is taken, so
    // the card already has its final height and the menu does not jump.
    placeholder(text = '') {
        this.actor.show();
        this._setIcon('', null);
        this.icon.opacity = 90;
        this.name.text = text;
        this.name.opacity = 170;
        for (const column of [this.cpu, this.mem]) {
            column.text = '—';
            column.remove_style_class_name('sorted');
            column.opacity = 120;
        }
    }

    _setIcon(key, app) {
        if (key === this._iconKey)
            return;
        this._iconKey = key;
        this.icon.gicon = app?.get_icon() ?? Gio.ThemedIcon.new('application-x-executable-symbolic');
    }

    update(proc, app, sort) {
        this.actor.show();
        this.icon.opacity = 255;
        this.name.opacity = 255;
        this._setIcon(app?.get_id() ?? '', app);
        this.name.text = app?.get_name() ?? proc.name;
        this.cpu.text = `${proc.cpu.toFixed(proc.cpu < 10 ? 1 : 0)}%`;
        this.mem.text = formatBytes(proc.mem);
        for (const [column, active] of [[this.cpu, sort === 'cpu'], [this.mem, sort === 'memory']]) {
            if (active)
                column.add_style_class_name('sorted');
            else
                column.remove_style_class_name('sorted');
            column.opacity = active ? 255 : 170;
        }
    }

    hide() {
        this.actor.hide();
    }

    destroy() {
        this.actor.destroy();
        this.actor = null;
        this.icon = null;
        this.name = null;
        this.cpu = null;
        this.mem = null;
    }
}

export class ResourcePopup {
    // pinned: this copy lives in the floating pinned panel, so its pin button
    // unpins instead of pinning.
    constructor(extension, {pinned = false} = {}) {
        this._ext = extension;
        const path = extension.path;

        // A plain box, not a PopupBaseMenuItem: GNOME styles a non-reactive
        // menu item as insensitive (dimmed text, #9b9b9d in the default
        // theme), and every color in the cards follows the menu text color.
        this.item = new St.BoxLayout({style_class: 'resource-bar-popup-item', x_expand: true});
        const root = new St.BoxLayout({orientation: VERTICAL, style_class: 'resource-bar-popup', x_expand: true});
        this.item.add_child(root);

        // Header: load and uptime, and the pin button on the right.
        const headerRow = new St.BoxLayout({style_class: 'resource-bar-popup-header-row', x_expand: true});
        this._header = new St.Label({
            style_class: 'resource-bar-popup-header',
            opacity: 200,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        headerRow.add_child(this._header);
        this._pin = new St.Button({
            style_class: 'resource-bar-pin',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: pinned ? _('Unpin') : _('Pin'),
            child: new St.Icon({icon_name: 'view-pin-symbolic', style_class: 'resource-bar-pin-icon'}),
        });
        if (pinned)
            this._pin.add_style_pseudo_class('checked');
        this._pin.connect('clicked', () => extension.setPinned(!pinned));
        headerRow.add_child(this._pin);
        root.add_child(headerRow);

        const grid = new Clutter.GridLayout({column_homogeneous: true});
        this._grid = new St.Widget({layout_manager: grid, style_class: 'resource-bar-grid', x_expand: true});
        root.add_child(this._grid);

        this._cards = {
            cpu: new Card('CPU', 'cpu', path),
            mem: new Card(_('Memory'), 'memory', path),
            net: new Card(_('Network'), 'download', path),
            disk: new Card(_('Disks'), 'disk', path),
            gpu: new Card('GPU', 'gpu', path),
        };
        this._cards.cpu.addCores();
        this._cards.cpu.addGraph();
        this._cards.mem.addGraph();
        this._cards.net.addGraph();
        this._cards.disk.addList();
        // TRANSLATORS: Disks card switch: space used on each disk vs. read/write activity.
        this._diskMode = new Segmented([
            ['space', pgettext('disks card', 'Space')],
            ['activity', pgettext('disks card', 'Activity')],
        ],
            mode => extension.setDiskCardMode(mode));
        this._cards.disk.addHeaderControl(this._diskMode.actor);
        this._cards.gpu.addGraph();
        this._diskRows = [];
        this._diskSig = null;

        this._cards.procs = new Card(_('Processes'), 'processes', path);
        this._cards.procs.addList();
        this._procMode = new Segmented([['cpu', 'CPU'], ['memory', _('Memory')]],
            mode => extension.setProcessesSort(mode));
        this._cards.procs.addHeaderControl(this._procMode.actor);
        this._cards.procs.value.text = '';
        this._procRows = [];

        // CPU | Memory, Network | GPU (Network takes the row without a GPU),
        // then Disks across the full width.
        this._gridLayout = grid;
        this._gpuLaidOut = null;
        grid.attach(this._cards.cpu.actor, 0, 0, 1, 1);
        grid.attach(this._cards.mem.actor, 1, 0, 1, 1);
        this._layoutGpuRow(false);
        grid.attach(this._cards.disk.actor, 0, 2, 2, 1);
        grid.attach(this._cards.procs.actor, 0, 3, 2, 1);
    }

    // The GPU is detected asynchronously after the menu is built, so the
    // second row is laid out again once we know whether there is one.
    _layoutGpuRow(hasGpu) {
        if (hasGpu === this._gpuLaidOut)
            return;
        this._gpuLaidOut = hasGpu;
        for (const actor of [this._cards.net.actor, this._cards.gpu.actor])
            actor.get_parent()?.remove_child(actor);
        this._gridLayout.attach(this._cards.net.actor, 0, 1, hasGpu ? 1 : 2, 1);
        if (hasGpu)
            this._gridLayout.attach(this._cards.gpu.actor, 1, 1, 1, 1);
    }

    // ctx: {snapshot, model, opts, thresholds, highlight, hasGpu, graphColors, accent, animMs,
    //       diskCardMode}
    refresh(ctx) {
        const {snapshot: s, model, opts, thresholds, highlight} = ctx;
        this._layoutGpuRow(ctx.hasGpu);
        let base;
        try {
            const fg = this._header.get_theme_node().get_foreground_color();
            base = {r: fg.red / 255, g: fg.green / 255, b: fg.blue / 255, a: 1};
        } catch {
            base = {r: 1, g: 1, b: 1, a: 1};
        }
        // Same contrast as GNOME's Quick Settings buttons (about 9 % of the
        // text color over the menu background).
        const cardBg = withAlpha(base, 0.09);
        // The dropdown always shows full units, whatever the panel uses.
        const popupOpts = {...opts, showUnits: true, net: {...opts.net, compact: false}};
        // Only the history graphs follow the "graph-colors" setting; bars,
        // titles, icons and values keep the menu text color.
        const colorOf = id => {
            const r = model.evaluate(id, s, popupOpts, thresholds);
            const graphBase = graphBaseColor(ctx.graphColors, categoryOf(id), base, ctx.accent);
            return {
                r,
                color: mixColors(base, highlight, r.factor),
                graphColor: mixColors(graphBase, highlight, r.factor),
            };
        };
        const animMs = ctx.animMs ?? 0;
        const series = (id, color, fill = true) =>
            ({values: model.normalizedHistory(id, s), color, fill, count: model.count(id), size: model.size});

        // Header
        if (s.system) {
            const load = s.system.load.map(v => v.toFixed(2)).join('  ');
            // TRANSLATORS: first %s is the load average, second is the uptime ("3h 12min").
            this._header.text = fmt(_('Load %s   ·   Up %s'), load, formatDuration(s.system.uptime));
        }

        // CPU
        {
            const card = this._cards.cpu;
            const {r, color, graphColor} = colorOf('cpu_usage');
            card.value.text = r.text;
            card.setAccent(color, cardBg);
            const parts = [];
            if (s.cpuTemp !== null)
                parts.push(`${Math.round(s.cpuTemp)}°C`);
            if (s.cpuFreq)
                parts.push(`${(s.cpuFreq.mhz / 1000).toFixed(2)} GHz`);
            const n = s.cpu.cores.length;
            parts.push(fmt(ngettext('%d core', '%d cores', n), n));
            card.setLines(parts.join('  ·  '));
            const [a, c] = thresholds.cpu_usage;
            card.cores.update(s.cpu.cores, v => mixColors(base, highlight, gradientFactor(v, a, c)), animMs);
            card.graph.setSeries([series('cpu_usage', graphColor)], withAlpha(base, 0.05), animMs);
        }

        // Memory
        {
            const card = this._cards.mem;
            const {r, color, graphColor} = colorOf('ram_pct');
            card.value.text = r.text;
            card.setAccent(color, cardBg);
            if (s.mem) {
                const swap = s.mem.swapTotal > 0
                    ? `Swap ${Math.round(s.mem.swapPct)}%  ·  ${formatUsage(s.mem.swapUsed, s.mem.swapTotal)}`
                    : _('No swap');
                card.setLines(`${formatUsage(s.mem.used, s.mem.total)}`, swap);
            }
            card.graph.setSeries([series('ram_pct', graphColor)], withAlpha(base, 0.05), animMs);
        }

        // Network
        {
            const card = this._cards.net;
            const rx = colorOf('net_rx');
            const tx = colorOf('net_tx');
            const rate = v => formatRate(v, {unit: opts.net.unit});
            card.value.text = s.net ? `↓ ${rate(s.net.rx)}` : '--';
            card.setAccent(rx.color, cardBg);
            card.setLines(s.net ? `↑ ${rate(s.net.tx)}` : '',
                opts.iface ? fmt(_('Interface %s'), opts.iface) : _('Physical interfaces'));
            card.graph.setSeries([
                series('net_rx', rx.graphColor),
                series('net_tx', withAlpha(tx.graphColor, 0.55), false),
            ], withAlpha(base, 0.05), animMs);
        }

        // Disks
        {
            const card = this._cards.disk;
            const list = s.diskList ?? [];
            const sig = list.map(d => d.path).join('\n');
            if (sig !== this._diskSig) {
                this._diskSig = sig;
                this._diskRows.forEach(row => row.destroy());
                this._diskRows = list.map(() => {
                    const row = new DiskRow();
                    card.list.add_child(row.actor);
                    return row;
                });
            }
            const activity = ctx.diskCardMode === 'activity';
            this._diskMode.setActive(activity ? 'activity' : 'space');
            const [a, c] = activity ? thresholds.disk_io : thresholds.disk;
            let worst = 0;
            list.forEach((m, i) => {
                if (activity) {
                    const io = s.diskIo?.[m.ioName];
                    const factor = io ? gradientFactor(io.util, a, c) : 0;
                    worst = Math.max(worst, factor);
                    const key = diskUtilKey(m.path);
                    const graphBase = graphBaseColor(ctx.graphColors, 'disk', base, ctx.accent);
                    this._diskRows[i].updateActivity(m.path, io, mixColors(base, highlight, factor), {
                        history: {values: model.normalizedHistory(key, s), count: model.count(key), size: model.size},
                        graphColor: mixColors(graphBase, highlight, factor),
                        background: withAlpha(base, 0.05),
                    }, animMs);
                } else {
                    const d = s.disks[m.path];
                    const factor = gradientFactor(d.pct, a, c);
                    worst = Math.max(worst, factor);
                    this._diskRows[i].update(d, mixColors(base, highlight, factor), animMs);
                }
            });
            card.value.text = fmt(ngettext('%d disk', '%d disks', list.length), list.length);
            card.setAccent(mixColors(base, highlight, worst), cardBg);
            card.setLines(list.length === 0 ? _('Calculating…') : '');
        }

        this._refreshProcesses(ctx, base, cardBg);

        // GPU
        {
            const card = this._cards.gpu;
            card.actor.visible = ctx.hasGpu;
            if (ctx.hasGpu) {
                const {r, color, graphColor} = colorOf('gpu_usage');
                card.value.text = r.text;
                card.setAccent(color, cardBg);
                const g = s.gpu;
                if (g?.suspended) {
                    card.setLines(_('Suspended (power saving)'));
                } else if (g) {
                    const parts = [];
                    if (g.temp !== null)
                        parts.push(`${Math.round(g.temp)}°C`);
                    if (g.vramUsed !== null && g.vramTotal)
                        parts.push(`VRAM ${formatUsage(g.vramUsed, g.vramTotal)}`);
                    card.title.text = shortGpuName(g.name);
                    card.setLines(parts.join('  ·  '));
                } else {
                    card.setLines(_('Waiting for data…'));
                }
                card.graph.setSeries([series('gpu_usage', graphColor)], withAlpha(base, 0.05), animMs);
            }
        }
    }

    // Top processes by CPU or memory; the card is hidden when set to none.
    _refreshProcesses(ctx, base, cardBg) {
        const card = this._cards.procs;
        const count = ctx.topProcesses ?? 0;
        card.actor.visible = count > 0;
        if (count === 0)
            return;
        card.setAccent(base, cardBg);
        while (this._procRows.length < count) {
            const row = new ProcessRow();
            card.list.add_child(row.actor);
            this._procRows.push(row);
        }
        const sort = ctx.processesSort === 'memory' ? 'memory' : 'cpu';
        this._procMode.setActive(sort);

        // TRANSLATORS: subtitle of the Processes card: the CPU column is an average.
        const windows = {
            30: _('CPU: average over the last 30 seconds'),
            60: _('CPU: average over the last minute'),
            300: _('CPU: average over the last 5 minutes'),
        };
        card.setLines(windows[ctx.processesWindow] ?? windows[60]);
        const list = ctx.snapshot.processes;
        if (!list) {
            this._procRows.forEach((row, i) => {
                if (i < count)
                    row.placeholder(i === 0 ? _('Calculating…') : '');
                else
                    row.hide();
            });
            return;
        }
        const key = sort === 'memory' ? 'mem' : 'cpu';
        const top = [...list].sort((a, b) => b[key] - a[key] || b.mem - a.mem).slice(0, count);
        const tracker = Shell.WindowTracker.get_default();
        this._procRows.forEach((row, i) => {
            if (i < top.length)
                row.update(top[i], tracker.get_app_from_pid(top[i].pid), sort);
            else
                row.hide();
        });
    }

    // Rows, switches and cards first (the GPU card is not in the grid on a
    // machine without a GPU), then the root that holds the rest.
    destroy() {
        for (const row of [...this._diskRows, ...this._procRows])
            row.destroy();
        this._diskRows = [];
        this._procRows = [];
        this._diskMode.destroy();
        this._diskMode = null;
        this._procMode.destroy();
        this._procMode = null;
        for (const card of Object.values(this._cards))
            card.destroy();
        this._cards = null;
        this.item.destroy();
        this.item = null;
        this._header = null;
        this._pin = null;
        this._grid = null;
        this._gridLayout = null;
    }
}

// "NVIDIA GeForce RTX 4080 SUPER" -> "RTX 4080 SUPER" so it fits half a row.
function shortGpuName(name) {
    if (!name || name === 'GPU')
        return 'GPU';
    return name.replace(/^(NVIDIA|AMD|Intel(\(R\))?)\s+/i, '').replace(/^(GeForce|Radeon)\s+/i, '');
}
