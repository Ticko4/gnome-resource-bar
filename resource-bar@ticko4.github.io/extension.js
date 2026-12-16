// Resource Bar — GNOME Shell extension inspired by Noctalia Shell's sysmon
// bar widget: one compact item per stat (icon + gauge/graph + value) that
// tints toward a highlight color as the value crosses its thresholds.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Sampler} from './lib/sampler.js';
import {
    STATS, StatModel, THRESHOLDS, categoryOf, diskUtilKey, fmt, gradientFactor, isValidKey, parseKey, sourcesFor,
} from './lib/stats.js';
import {WHITE, fromCogl, graphBaseColor, mixColors, parseColor} from './lib/color.js';
import {StatItem, iconFor} from './lib/widgets.js';
import {ResourcePopup} from './lib/popup.js';
import {PinnedPanel} from './lib/pinned.js';

const DEFAULT_HIGHLIGHT = '#FD4663';

const MONITOR_APPS = [
    'net.nokyan.Resources.desktop',
    'io.missioncenter.MissionCenter.desktop',
    'org.gnome.SystemMonitor.desktop',
    'gnome-system-monitor.desktop',
];

const REBUILD_KEYS = new Set([
    'stats', 'visualization', 'value-style', 'show-icon', 'show-value', 'show-units',
    'show-cpu-cores', 'label-min-width', 'spacing',
]);

function findMonitorApp() {
    const appSystem = Shell.AppSystem.get_default();
    for (const id of MONITOR_APPS) {
        const app = appSystem.lookup_app(id);
        if (app)
            return app;
    }
    return null;
}

// The opened app's own symbolic icon (Resources ships a speedometer), looked
// up in the hicolor theme of every data dir (flatpak exports included);
// falls back to a speedometer drawn for this extension.
function monitorIcon(app, extensionPath) {
    const name = `${app.get_id().replace(/\.desktop$/, '')}-symbolic.svg`;
    const dirs = [GLib.get_user_data_dir(), ...GLib.get_system_data_dirs()];
    for (const dir of dirs) {
        const path = GLib.build_filenamev([dir, 'icons', 'hicolor', 'symbolic', 'apps', name]);
        if (GLib.file_test(path, GLib.FileTest.EXISTS))
            return new Gio.FileIcon({file: Gio.File.new_for_path(path)});
    }
    return iconFor(extensionPath, 'gauge');
}

function loadThresholds(settings) {
    const stored = settings.get_value('thresholds').deepUnpack();
    const out = {};
    for (const [key, def] of Object.entries(THRESHOLDS)) {
        const t = stored[key];
        out[key] = Array.isArray(t) && t.length === 2 ? [Number(t[0]), Number(t[1])] : def.defaults;
    }
    return out;
}

const ResourceBarIndicator = GObject.registerClass(
class ResourceBarIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'Resource Bar', false);
        this._ext = ext;
        this._items = [];
        this._base = WHITE;
        this.add_style_class_name('resource-bar-button');

        this._box = new St.BoxLayout({style_class: 'resource-bar-box', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._box);

        this.popup = new ResourcePopup(ext);
        this.menu.box.add_child(this.popup.item);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const monitor = findMonitorApp();
        if (monitor) {
            // TRANSLATORS: %s is the system monitor app, e.g. "Resources".
            this.menu.addAction(fmt(_('Open %s'), monitor.get_name()), () => monitor.activate(),
                monitorIcon(monitor, ext.path));
        }
        this.menu.addAction(_('Settings'), () => ext.openPreferences(), 'preferences-system-symbolic');
        this._menuOpenId = this.menu.connect('open-state-changed', (_menu, open) => ext.onMenuOpenChanged(open));
        // Hidden when a fullscreen window covers the primary monitor.
        this.connect('notify::mapped', () => ext.onVisibilityChanged());

        // Hidden probe that resolves the system accent color (-st-accent-color);
        // St recomputes its theme node whenever the accent changes in Settings.
        this._accentProbe = new St.Widget({style: 'color: -st-accent-color;', visible: false});
        this.add_child(this._accentProbe);

        this.connect('style-changed', () => this._syncBaseColor());
    }

    _syncBaseColor() {
        if (!this.get_stage())
            return;
        this._base = fromCogl(this.get_theme_node().get_foreground_color());
    }

    readAccent() {
        if (!this._accentProbe.get_stage())
            return this._base;
        return fromCogl(this._accentProbe.get_theme_node().get_foreground_color());
    }

    rebuild(config) {
        this._box.destroy_all_children();
        this._items = [];
        this._box.set_style(`spacing: ${config.spacing}px;`);
        for (const key of config.stats) {
            const item = new StatItem(key, config, this._ext.path);
            this._box.add_child(item);
            this._items.push(item);
        }
        if (this._items.length === 0) {
            // Keep something clickable so the menu and settings stay reachable.
            this._box.add_child(new St.Icon({
                gicon: iconFor(this._ext.path, 'cpu'),
                style_class: 'system-status-icon',
            }));
        }
    }

    refresh(ctx) {
        const {snapshot, model, opts, thresholds, highlight} = ctx;
        const base = this._base;
        for (const item of this._items) {
            const key = item.statKey;
            // Graphs may start from the accent or the resource's color;
            // gauges, icons and values keep the panel text color.
            const graphBase = graphBaseColor(ctx.graphColors, categoryOf(key), base, ctx.accent);
            const result = model.evaluate(key, snapshot, opts, thresholds);
            const def = STATS[parseKey(key).id];
            // GPU items are hidden once we know there is no supported GPU.
            item.visible = !(def.source === 'gpu' && ctx.gpuChecked && !ctx.hasGpu);
            const [activity, critical] = thresholds[def.threshold];
            item.update({
                result,
                color: mixColors(base, highlight, result.factor),
                base,
                graphColor: mixColors(graphBase, highlight, result.factor),
                colorFor: v => mixColors(base, highlight, gradientFactor(v, activity, critical)),
                history: () => model.normalizedHistory(key, snapshot),
                historyCount: model.count(key),
                historySize: model.size,
                widest: model.widestTexts(key, snapshot, opts),
                animMs: ctx.animMs,
                cores: snapshot.cpu.cores,
            });
        }
    }

    _onDestroy() {
        if (this._menuOpenId) {
            this.menu.disconnect(this._menuOpenId);
            this._menuOpenId = 0;
        }
        this.popup?.destroy();
        this.popup = null;
        super._onDestroy();
    }
});

export default class ResourceBarExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._sampler = new Sampler();
        this._model = new StatModel();
        this._menuOpen = false;

        this._loadConfig();
        this._createIndicator();
        this._syncPinned();
        this._settingsChangedId = this._settings.connect('changed', (_s, key) => this._onSettingChanged(key));
        this._restartTimer();
        this._tick();
    }

    disable() {
        this._stopTimers();
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        this._pinned?.destroy();
        this._pinned = null;
        // Unmapping the indicator may pause sampling on the way; the timers
        // are stopped again right after.
        this._indicator?.destroy();
        this._indicator = null;
        this._stopTimers();
        this._paused = false;
        this._sampler?.destroy();
        this._sampler = null;
        this._model = null;
        this._settings = null;
    }

    _loadConfig() {
        const s = this._settings;
        const config = {
            stats: s.get_strv('stats').filter(isValidKey),
            visualization: s.get_string('visualization'),
            valueStyle: s.get_string('value-style'),
            showIcon: s.get_boolean('show-icon'),
            showValue: s.get_boolean('show-value'),
            showCpuCores: s.get_boolean('show-cpu-cores'),
            labelMinWidth: s.get_int('label-min-width'),
            graphColors: s.get_string('graph-colors'),
            diskCardMode: s.get_string('disk-card-mode'),
            topProcesses: s.get_int('top-processes'),
            processesSort: s.get_string('processes-sort'),
            processesWindow: s.get_int('processes-window'),
            smooth: s.get_boolean('smooth-animation'),
            spacing: s.get_int('spacing'),
        };
        // Like Noctalia: icon, value and visualization cannot all be hidden.
        if (!config.showIcon && !config.showValue && config.visualization === 'none')
            config.showValue = true;
        this._config = config;

        this._opts = {
            showUnits: s.get_boolean('show-units'),
            iface: s.get_string('network-interface'),
            net: {
                unit: s.get_string('network-speed-unit'),
                compact: s.get_boolean('network-speed-compact'),
                decimals: s.get_int('network-speed-decimals'),
            },
        };
        this._highlight = parseColor(s.get_string('highlight-color'), parseColor(DEFAULT_HIGHLIGHT));
        this._thresholds = loadThresholds(s);
        // Graphs span the chosen time: one point per update.
        this._model.setSize(s.get_int('graph-span') * 1000 / this._intervalMs());
        this._sampler.setOptions({
            diskPath: s.get_string('disk-path'),
            networkInterface: s.get_string('network-interface'),
            interval: this._intervalMs(),
        });
        this._sampler.setDiskPaths(config.stats.map(k => parseKey(k).param).filter(Boolean));
        this._syncSources();
    }

    _intervalMs() {
        return Math.round(Math.max(0.5, this._settings.get_double('update-interval')) * 1000);
    }

    _syncSources() {
        const sources = sourcesFor(this._config.stats);
        // Cheap sources are always sampled so the dropdown has history.
        for (const src of ['cpu', 'mem', 'net', 'cpuTemp', 'disk', 'diskio'])
            sources.add(src);
        // The menu and the pinned panel show every card.
        const shown = this._menuOpen || Boolean(this._pinned);
        if (shown) {
            for (const src of ['cpuFreq', 'gpu', 'system'])
                sources.add(src);
        }
        // Processes are read every 5 s in the background so their CPU
        // average is ready when the menu opens, and on every update while
        // it is open.
        if (this._config.topProcesses > 0)
            sources.add('processes');
        this._sampler.setOptions({
            processesEvery: shown ? 0 : 5000,
            processesWindow: this._config.processesWindow,
        });
        this._sampler.setSources(sources);
    }

    _createIndicator() {
        this._indicator?.destroy();
        const indicator = new ResourceBarIndicator(this);
        // The shell can destroy the panel (e.g. on shutdown) before disable().
        indicator.connect('destroy', () => {
            if (this._indicator === indicator)
                this._indicator = null;
        });
        this._indicator = indicator;
        this._indicator.rebuild(this._config);
        Main.panel.addToStatusArea(this.uuid, this._indicator,
            this._settings.get_int('panel-index'), this._settings.get_string('panel-position'));
        this._refreshUi();
        this.onVisibilityChanged();
    }

    // Pauses all reading while the top bar is hidden (a fullscreen app or
    // game on the primary monitor), if enabled, and resumes when it is back.
    // A pinned panel stays on screen over fullscreen apps, so it keeps
    // everything running.
    onVisibilityChanged() {
        if (!this._indicator)
            return;
        const hidden = !this._indicator.mapped && !this._pinned;
        const pause = Boolean(hidden && this._settings.get_boolean('pause-when-hidden'));
        if (pause === Boolean(this._paused))
            return;
        this._paused = pause;
        if (pause) {
            this._stopTimers();
            this._sampler.reset(); // also stops nvidia-smi
            return;
        }
        // Back: start fresh deltas and graphs, read now and again shortly so
        // rates are current within a fraction of a second.
        this._sampler.reset();
        this._model.clearAll();
        this._tick();
        this._quickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._quickId = 0;
            this._tick();
            return GLib.SOURCE_REMOVE;
        });
        this._restartTimer();
    }

    _stopTimers() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        if (this._quickId) {
            GLib.source_remove(this._quickId);
            this._quickId = 0;
        }
    }

    _onSettingChanged(key) {
        this._loadConfig();
        switch (key) {
        case 'panel-position':
        case 'panel-index':
            this._createIndicator();
            return;
        case 'update-interval':
            this._restartTimer();
            break;
        case 'pause-when-hidden':
            this.onVisibilityChanged();
            break;
        case 'pinned':
            this._syncPinned();
            return;
        case 'pinned-position':
            return;
        case 'disk-path':
            this._model.clear(['disk_used_pct', 'disk_used', 'disk_free_pct', 'disk_free']);
            break;
        case 'network-interface':
            this._model.clear(['net_rx', 'net_tx']);
            break;
        }
        if (REBUILD_KEYS.has(key))
            this._indicator.rebuild(this._config);
        this._refreshUi();
    }

    _restartTimer() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
        if (this._paused)
            return;
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._intervalMs(), () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this._timerId, '[resource-bar] sample');
    }

    async _tick() {
        const sampler = this._sampler;
        let fresh = false;
        try {
            fresh = await sampler.sample();
        } catch (e) {
            console.error(`[resource-bar] ${e}`);
        }
        // The extension may have been disabled while sampling.
        if (!fresh || sampler !== this._sampler)
            return;
        // Also record every disk's activity so the Discos card can graph it.
        const diskKeys = (sampler.snapshot.diskList ?? []).map(m => diskUtilKey(m.path));
        this._model.push(sampler.snapshot, [...this._config.stats, ...diskKeys]);
        this._refreshUi();
    }

    _refreshUi() {
        if (!this._indicator)
            return;
        const ctx = {
            snapshot: this._sampler.snapshot,
            model: this._model,
            opts: this._opts,
            thresholds: this._thresholds,
            highlight: this._highlight,
            hasGpu: this._sampler.hasGpu,
            gpuChecked: this._sampler.discovered,
            graphColors: this._config.graphColors,
            diskCardMode: this._config.diskCardMode,
            topProcesses: this._config.topProcesses,
            processesSort: this._config.processesSort,
            processesWindow: this._config.processesWindow,
            // Glide slightly longer than the interval: the next sample
            // normally arrives just before the motion ends and continues it
            // from where it is, so gauges and graphs never stop and restart.
            animMs: this._config.smooth ? Math.round(this._intervalMs() * 1.05) : 0,
            accent: this._config.graphColors === 'accent' ? this._indicator.readAccent() : null,
        };
        this._indicator.refresh(ctx);
        if (this._menuOpen)
            this._indicator.popup?.refresh(ctx);
        this._pinned?.popup.refresh(ctx);
    }

    // Pin button: on the menu it pins the cards where the menu is; on the
    // pinned panel it unpins. The "pinned" setting drives _syncPinned().
    setPinned(pinned) {
        if (pinned) {
            const box = this._indicator?.menu.box;
            if (box?.mapped) {
                const [x, y] = box.get_transformed_position();
                this.savePinnedPosition(x, y);
            }
            this._indicator?.menu.close();
        }
        this._settings.set_boolean('pinned', pinned);
    }

    savePinnedPosition(x, y) {
        this._settings.set_value('pinned-position', new GLib.Variant('(ii)', [Math.round(x), Math.round(y)]));
    }

    _syncPinned() {
        const want = this._settings.get_boolean('pinned');
        if (want === Boolean(this._pinned))
            return;
        if (want) {
            const [x, y] = this._settings.get_value('pinned-position').deepUnpack();
            try {
                this._pinned = new PinnedPanel(this, x, y);
            } catch (e) {
                console.error(`[resource-bar] cannot pin the panel: ${e}`);
                return;
            }
        } else {
            this._pinned.destroy();
            this._pinned = null;
        }
        this._syncSources();
        this.onVisibilityChanged();
        this._refreshUi();
        if (want)
            this._tick();
    }

    // Called by the switches on the Disks and Processes cards; the settings
    // change refreshes the menu.
    setDiskCardMode(mode) {
        this._settings.set_string('disk-card-mode', mode);
    }

    setProcessesSort(mode) {
        this._settings.set_string('processes-sort', mode);
    }

    onMenuOpenChanged(open) {
        this._menuOpen = open;
        this._syncSources();
        if (open) {
            this._refreshUi();
            this._tick();
        }
    }
}
