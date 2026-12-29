import * as Config from './config.js';
import * as Forest from './forest.js';
import * as Ecs from './ecs.js';
import * as Events from './events.js';
import * as Focus from './focus.js';
import * as Geom from './geom.js';
import * as GrabOp from './grab_op.js';
import * as Keybindings from './keybindings.js';
import * as Lib from './lib.js';
import * as log from './log.js';
import * as PanelSettings from './panel_settings.js';
import * as Rect from './rectangle.js';
import * as Settings from './settings.js';
import * as Tiling from './tiling.js';
import * as Window from './window.js';
import * as auto_tiler from './auto_tiler.js';
import * as utils from './utils.js';
import * as Executor from './executor.js';
import * as movement from './movement.js';
import * as add_exception from './dialog_add_exception.js';
import * as exec from './executor.js';
import * as dbus_service from './dbus_service.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import type {Entity} from './ecs.js';
import type {ExtEvent} from './events.js';
import {Rectangle} from './rectangle.js';
import {getBorderRadii, is_desktop_window} from './window.js';

import {Fork} from './fork.js';

const display = global.display;
const wim = global.window_manager;
const wom = global.workspace_manager;

const Movement = movement.Movement;

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
const {GlobalEvent, WindowEvent} = Events;
const {cursor_rect, is_keyboard_op, is_resize_op, is_move_op} = Lib;
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
const {
    layoutManager,
    overview,
    screenShield,
    sessionMode,
    windowAttentionHandler,
} = Main;
import {ScreenShield} from 'resource:///org/gnome/shell/ui/screenShield.js';
import {
    // AppSwitcher,
    // AppIcon,
    WindowSwitcherPopup,
} from 'resource:///org/gnome/shell/ui/altTab.js';
// import { SwitcherList } from 'resource:///org/gnome/shell/ui/switcherPopup.js';
import {Workspace} from 'resource:///org/gnome/shell/ui/workspace.js';
import {WorkspaceThumbnail} from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import * as Tags from './tags.js';
import {get_current_path} from './paths.js';

const MOSAIC_CACHED_STATE = 'mosaic-cached-state';

enum Style {
    Light,
    Dark,
}

interface Display {
    area: Rectangle;
    ws: Rectangle;
}

interface Monitor extends Rectangular {
    index: number;
}

interface Injection {
    object: any;
    method: string;
    func: any;
}

interface DeferredTile {
    id: SignalID;
    last: Rectangle;
    stable: number;
    ticks: number;
    moved_once: boolean;
}

/** A pending re-homing of a toplevel tree onto a [monitor, workspace] slot */
type Migration = [Fork, MonitorID, WorkspaceID, Rectangle];

export class Ext extends Ecs.System<ExtEvent> {
    /** Mechanism for managing keybindings */
    keybindings: Keybindings.Keybindings = new Keybindings.Keybindings(this);

    /** Manage interactions with GSettings */
    settings: Settings.ExtensionSettings = new Settings.ExtensionSettings();

    // Widgets

    /** An overlay which shows a preview of where a window will be moved */
    overlay: St.Widget = new St.BoxLayout({
        visible: false,
        opacity: 85,
    });

    /** DBus */
    dbus: dbus_service.Service = new dbus_service.Service();

    // State

    /** Animate window movements */
    animate_windows: boolean = true;

    conf: Config.Config = new Config.Config();

    conf_watch: null | [any, SignalID] = null;

    /** Column sizes in snap-to-grid */
    column_size: number = 32;

    /** The currently-loaded theme variant */
    current_style: Style = Style.Dark;

    /** Set when the display configuration has been triggered for execution */
    displays_updating: SignalID | null = null;

    /** Row size in snap-to-grid */
    row_size: number = 32;

    /** The known display configuration, for tracking monitor removals and changes */
    displays: [number, Map<number, Display>] = [
        global.display.get_primary_monitor(),
        new Map(),
    ];

    /** The current scaling factor in GNOME Shell */
    dpi: number = St.ThemeContext.get_for_stage(global.stage).scale_factor;

    drag_signal: null | SignalID = null;

    /** If set, the user is currently selecting a window to add to floating exceptions */
    exception_selecting: boolean = false;

    exception_select_timeout: null | SignalID = null;

    /** The number of pixels between windows */
    gap_inner: number = 0;

    /** Exactly half of the value of the inner gap */
    gap_inner_half: number = 0;

    /** Previously-set value of the inner gap */
    gap_inner_prev: number = 0;

    /** The number of pixels around a display's work area */
    gap_outer: number = 0;

    /** Previously-set value of the outer gap */
    gap_outer_prev: number = 0;

    /** Per-side override for the gap above tiled windows (0 = use gap_outer) */
    gap_outer_top: number = 0;

    /** Per-side override for the gap right of tiled windows (0 = use gap_outer) */
    gap_outer_right: number = 0;

    /** Per-side override for the gap below tiled windows (0 = use gap_outer) */
    gap_outer_bottom: number = 0;

    /** Per-side override for the gap left of tiled windows (0 = use gap_outer) */
    gap_outer_left: number = 0;

    /** Information about a current possible grab operation */
    grab_op: GrabOp.GrabOp | null = null;

    /** A display config update is triggered on a workspace addition */
    ignore_display_update: boolean = false;

    /** Last known workspace indices, for translating layouts on reorder */
    workspace_indices: Map<Meta.Workspace, number> = new Map();

    /** Functions replaced in GNOME */
    injections: Array<Injection> = new Array();

    /** The window that was focused before the last window */
    private prev_focused: [null | Entity, null | Entity] = [null, null];

    /** Initially set to true when the extension is initializing */
    init: boolean = true;

    migration_exec: exec.OnceExecutor<Migration, Migration[]> | null = null;

    /** Set when a window is being moved by the mouse */
    moved_by_mouse: boolean = false;

    workareas_update: null | SignalID = null;

    /** Whether a workspace switch is currently in progress */
    is_switching_workspace: boolean = false;

    /** Timeout ID for delayed border showing */
    border_timeout: null | SignalID = null;

    /** Record of misc. global objects and their attached signals */
    private signals: Map<GObject.Object, Array<SignalID>> = new Map();

    private size_requests: Map<GObject.Object, SignalID> = new Map();

    /** Auto-tile timers for windows that move after mapping (tab drags) */
    private deferred_tiles: Map<Entity, DeferredTile> = new Map();

    /** Stores windows that were focused on a workspace */
    private workspace_active: Map<number, null | Entity> = new Map();

    // Entity-component associations

    /** Store for stable sequences of each registered window */
    ids: Ecs.Storage<number> = this.register_storage();

    /** Store for keeping track of which monitor + workspace a window is on */
    monitors: Ecs.Storage<[number, number]> = this.register_storage();

    /** Stores movements that have been queued */
    movements: Ecs.Storage<Rectangular> = this.register_storage();

    /** Store for names associated with windows */
    names: Ecs.Storage<string> = this.register_storage();

    schedule_idle_timeout: null | SignalID = null;

    /** Signal ID which handles size-changed signals */
    size_changed_signal: SignalID = 0;

    /** Store for size-changed signals attached to each window */
    size_signals: Ecs.Storage<SignalID[]> = this.register_storage();

    /** Set to true if a window is snapped to the grid */
    snapped: Ecs.Storage<boolean> = this.register_storage();

    /** Primary storage for the window entities, containing the actual window */
    windows: Ecs.Storage<Window.ShellWindow> = this.register_storage();

    /** Signals which have been registered for each window */
    window_signals: Ecs.Storage<Array<SignalID>> = this.register_storage();

    // Systems

    /** Manages automatic tiling behaviors in the shell */
    auto_tiler: auto_tiler.AutoTiler | null = null;

    /** Performs focus selections */
    focus_selector: Focus.FocusSelector = new Focus.FocusSelector();

    /** Calculates window placements when tiling and focus-switching */
    tiler: Tiling.Tiler = new Tiling.Tiler(this);

    exceptions_ipc: utils.AsyncIPC | null = null;

    constructor() {
        super(new Executor.GLibExecutor());

        this.load_settings();

        this.conf.reload();

        this.dbus.FocusUp = () => this.focus_up();
        this.dbus.FocusDown = () => this.focus_down();
        this.dbus.FocusLeft = () => this.focus_left();
        this.dbus.FocusRight = () => this.focus_right();

        this.dbus.WindowFocus = (window: [number, number]) => {
            const target_window = this.windows.get(window);
            if (target_window) {
                target_window.activate(this);
                this.on_focused(target_window);
            }
        };

        this.dbus.WindowList = (): Array<
            [[number, number], string, string, string]
        > => {
            const wins = new Array();

            for (const window of this.tab_list(Meta.TabList.NORMAL, null)) {
                const string = window.window_app?.get_id();
                wins.push([
                    window.entity,
                    window.title(this),
                    window.name(this),
                    string ? string : '',
                ]);
            }

            return wins;
        };

        this.dbus.WindowQuit = (win: [number, number]) => {
            this.windows.get(win)?.meta.delete(global.get_current_time());
        };
    }

    toJSON() {
        let data = {
            ids: this.ids,
            monitors: this.monitors,
            movements: this.movements,
            names: this.names,
            snapped: this.snapped,
            windows: this.windows,
            auto_tiler: this.auto_tiler,
            entities: this.entities_,
            storages: this.storages,
            tags: this.tags_.map(set => [...set]),
            free_slots: this.free_slots,
            displays: [
                this.displays[0],
                Array.from(this.displays[1].entries()),
            ],
        };
        return data;
    }

    static fromJSON(data: any): Ext | null {
        function getWindowMeta(id: number) {
            const workspaceManager = global.workspace_manager;

            let windows: Array<Meta.Window> = [];

            for (let i = 0; i < workspaceManager.get_n_workspaces(); i++) {
                let workspace = workspaceManager.get_workspace_by_index(i);
                if (workspace) {
                    let win = workspace.list_windows();
                    windows.push(...win);
                }
            }
            return windows.find(window => window.get_id() === id);
        }

        let created: Ext | null = null;
        try {
            let ext = new Ext();
            created = ext;
            ext.ids = Ecs.Storage.fromJSON<number>(data.ids.store, obj => obj);
            ext.monitors = Ecs.Storage.fromJSON<[number, number]>(
                data.monitors.store,
                obj => obj
            );
            ext.movements = Ecs.Storage.fromJSON<Rectangular>(
                data.movements.store,
                obj => obj
            );
            ext.names = Ecs.Storage.fromJSON<string>(
                data.names.store,
                obj => obj
            );
            ext.snapped = Ecs.Storage.fromJSON<boolean>(
                data.snapped.store,
                obj => obj
            );

            let window_store = data.windows.store;
            for (const win of window_store) {
                let meta;
                if (win) meta = getWindowMeta(win[1].meta_id);
                if (meta) win[1].meta = meta;
            }
            ext.windows = Ecs.Storage.fromJSON<Window.ShellWindow>(
                window_store,
                obj => Window.ShellWindow.fromJSON(obj, ext!)
            );
            const forest = Forest.Forest.fromJSON(data.auto_tiler.forest);
            const attached = Ecs.Storage.fromJSON<Entity>(
                data.auto_tiler.attached.store,
                (obj: any) => obj
            );
            ext.auto_tiler = new auto_tiler.AutoTiler(forest, attached);
            ext.entities_ = data.entities;
            data.storages.forEach((storage: any) => {
                for (const item of storage.store) {
                    if (item && item[1].meta_id)
                        item[1].meta = getWindowMeta(item[1].meta_id);
                }
            });
            ext.storages = data.storages.map((obj: any) =>
                Ecs.Storage.fromJSON(obj.store, val =>
                    val.meta_id ? Window.ShellWindow.fromJSON(val, ext) : val
                )
            );
            ext.tags_ = data.tags.map(
                (val: any) =>
                    new Set(Array.isArray(val) ? val : Object.entries(val))
            );
            ext.free_slots = data.free_slots;
            if (data.displays) {
                const [primary, entries] = data.displays;
                const restored = new Map<number, Display>();
                for (const [index, {area, ws}] of entries) {
                    restored.set(index, {
                        area: Rectangle.fromJSON(area),
                        ws: Rectangle.fromJSON(ws),
                    });
                }
                ext.displays = [primary, restored];
            }
            log.debug('CACHE SUCCESSFULLY RESTORED');
            return ext;
        } catch (error) {
            created?.tiler.destroy();
            created?.overlay.destroy();
            created?.dbus.destroy();
            throw error;
        }
    }

    // System interface

    /** Registers a generic callback to be executed in the event loop. */
    register_fn(callback: () => void, name?: string) {
        this.register({tag: 1, callback, name});
    }

    /** Executes an event on the system */
    run(event: ExtEvent) {
        switch (event.tag) {
            /** Callback Event */
            case 1:
                event.callback();
                break;

            /** Window Event */
            case 2:
                let win = event.window;

                /** Validate that the window's actor still exists. */
                if (!win.actor_exists()) return;

                if (event.kind.tag === 1) {
                    const {window} = event;

                    let movement = this.movements.remove(window.entity);
                    if (!movement) return;

                    let actor = window.meta.get_compositor_private();
                    if (!actor) {
                        this.auto_tiler?.detach_window(this, window.entity);
                        return;
                    }

                    actor.remove_all_transitions();
                    const {x, y, width, height} = movement;

                    window.meta.move_resize_frame(true, x, y, width, height);
                    window.meta.move_frame(true, x, y);

                    this.monitors.insert(window.entity, [
                        win.meta.get_monitor(),
                        win.workspace_id(),
                    ]);

                    if (win.activate_after_move) {
                        win.activate_after_move = false;
                        win.activate(this);
                    }

                    return;
                }

                switch (event.kind.event) {
                    case WindowEvent.Maximize:
                        this.unset_grab_op();
                        this.on_maximize(win);
                        break;

                    case WindowEvent.Minimize:
                        this.unset_grab_op();
                        this.on_minimize(win);
                        break;

                    case WindowEvent.Size:
                        if (
                            this.auto_tiler &&
                            !win.is_maximized() &&
                            !win.meta.is_fullscreen()
                        ) {
                            this.auto_tiler.reflow(this, win.entity);
                        }
                        break;

                    case WindowEvent.Workspace:
                        this.on_workspace_changed(win);
                        break;

                    case WindowEvent.Fullscreen:
                        if (this.auto_tiler) {
                            const attachment = this.auto_tiler.attached.get(
                                win.entity
                            );
                            if (attachment && !win.meta.is_fullscreen()) {
                                this.auto_tiler.reflow(this, win.entity);
                            }
                        }

                        break;
                }

                break;

            /** Window Create Event */
            case 3:
                let actor = event.window.get_compositor_private();
                if (!actor) return;

                this.on_window_create(event.window, actor);
                break;

            /** Stateless global events */
            case 4:
                switch (event.event) {
                    case GlobalEvent.MonitorsChanged:
                        this.update_display_configuration(false);
                        break;

                    case GlobalEvent.OverviewShown:
                        this.on_overview_shown();
                        break;
                }

                break;
        }
    }

    // Extension methods
    open_preferences() {
        globalThis.MosaicExtension.openPreferences();
    }

    activate_window(window: Window.ShellWindow | null) {
        if (window) {
            window.activate(this);
        }
    }

    active_monitor(): number {
        return display.get_current_monitor();
    }

    active_window_list(): Array<Window.ShellWindow> {
        let workspace = wom.get_active_workspace();
        return this.tab_list(Meta.TabList.NORMAL_ALL, workspace);
    }

    active_workspace(): number {
        return wom.get_active_workspace_index();
    }

    actor_of(entity: Entity): null | Clutter.Actor {
        const window = this.windows.get(entity);
        return window ? window.meta.get_compositor_private() : null;
    }

    /// Connects a callback signal to a GObject, and records the signal.
    connect(
        object: GObject.Object,
        property: string,
        callback: (...args: any) => boolean | void
    ): SignalID {
        const signal = object.connect(property, callback);
        const entry = this.signals.get(object);
        if (entry) {
            entry.push(signal);
        } else {
            this.signals.set(object, [signal]);
        }

        return signal;
    }

    connect_meta(
        win: Window.ShellWindow,
        signal: string,
        callback: (...args: any[]) => void
    ): number {
        const id = win.meta.connect(signal, () => {
            if (win.actor_exists()) callback();
        });

        this.window_signals.get_or(win.entity, () => new Array()).push(id);

        return id;
    }

    connect_size_signal(
        win: Window.ShellWindow,
        signal: string,
        func: () => void
    ): number {
        return this.connect_meta(win, signal, () => {
            if (!this.contains_tag(win.entity, Tags.Blocked)) func();
        });
    }

    connect_window(win: Window.ShellWindow) {
        const size_event = () => {
            const old = this.size_requests.get(win.meta);

            if (old) {
                GLib.source_remove(old);
            }

            const id = GLib.timeout_add(GLib.PRIORITY_LOW, 500, () => {
                this.size_requests.delete(win.meta);
                this.register(Events.window_event(win, WindowEvent.Size));
                return false;
            });

            this.size_requests.set(win.meta, id);
        };

        this.connect_meta(win, 'workspace-changed', () => {
            this.register(Events.window_event(win, WindowEvent.Workspace));
        });

        this.size_signals.insert(win.entity, [
            this.connect_size_signal(win, 'size-changed', size_event),

            this.connect_size_signal(win, 'position-changed', size_event),

            this.connect_size_signal(win, 'notify::minimized', () => {
                this.register(Events.window_event(win, WindowEvent.Minimize));
            }),
        ]);
    }

    exception_add(win: Window.ShellWindow) {
        this.exception_selecting = false;
        let d = new add_exception.AddExceptionDialog(
            // Cancel
            () => this.exception_dialog(),
            // this_app
            () => {
                let wmclass = win.identity(this);
                if (wmclass) this.conf.add_app_exception(wmclass);
                this.exception_dialog();
            },
            // current-window
            () => {
                let wmclass = win.identity(this);
                if (wmclass)
                    this.conf.add_window_exception(wmclass, win.title(this));
                this.exception_dialog();
            },
            // Reload the tiling config on dialog close
            () => {
                this.conf.reload();
                this.tiling_config_reapply();
            }
        );
        d.open();
    }

    exception_dialog() {
        let path = get_current_path() + '/floating_exceptions/main.js';

        const event_handler = (event: string): boolean => {
            switch (event) {
                case 'MODIFIED':
                    this.register_fn(() => {
                        this.conf.reload();
                        this.tiling_config_reapply();
                    });
                    break;
                case 'SELECT':
                    this.register_fn(() => this.exception_select());
                    return false;
            }

            return true;
        };

        if (!this.exceptions_ipc)
            this.exceptions_ipc = utils.async_process_ipc(
                ['gjs', '--module', path],
                () => {
                    this.exceptions_ipc = null;
                }
            );

        if (this.exceptions_ipc) {
            const generator = (stdout: any, res: any) => {
                try {
                    const [bytes] = stdout.read_line_finish(res);
                    if (bytes) {
                        if (
                            event_handler(
                                (
                                    new TextDecoder().decode(bytes) as string
                                ).trim()
                            ) &&
                            this.exceptions_ipc
                        ) {
                            this.exceptions_ipc.stdout.read_line_async(
                                0,
                                this.exceptions_ipc.cancellable,
                                generator
                            );
                        }
                    }
                } catch (why) {
                    log.error(
                        `failed to read response from floating exceptions dialog: ${why}`
                    );
                }
            };

            this.exceptions_ipc.stdout.read_line_async(
                0,
                this.exceptions_ipc.cancellable,
                generator
            );
        }
    }

    exception_select() {
        if (this.exception_select_timeout) {
            GLib.source_remove(this.exception_select_timeout);
            this.exception_select_timeout = null;
        }
        this.exception_select_timeout = GLib.timeout_add(
            GLib.PRIORITY_LOW,
            500,
            () => {
                this.exception_select_timeout = null;
                this.exception_selecting = true;
                overview.show();
                return false;
            }
        );
    }

    exit_modes() {
        this.tiler.exit();
        this.overlay.visible = false;
    }

    find_monitor_to_retach(width: number, height: number): [number, Display] {
        if (!this.settings.workspaces_only_on_primary()) {
            for (const [index, display] of this.displays[1]) {
                if (
                    display.area.width == width &&
                    display.area.height == height
                ) {
                    return [index, display];
                }
            }
        }

        const primary = display.get_primary_monitor();
        return [primary, this.displays[1].get(primary) as Display];
    }

    focus_left() {
        this.activate_window(this.focus_selector.left(this, null));
    }

    focus_right() {
        this.activate_window(this.focus_selector.right(this, null));
    }

    focus_down() {
        this.activate_window(this.focus_selector.down(this, null));
    }

    focus_up() {
        this.activate_window(this.focus_selector.up(this, null));
    }

    focus_window(): Window.ShellWindow | null {
        return this.get_window(display.get_focus_window());
    }

    /// Fetches the window component from the entity associated with the metacity window metadata.
    get_window(meta: Meta.Window | null): Window.ShellWindow | null {
        let entity = this.window_entity(meta);
        return entity ? this.windows.get(entity) : null;
    }

    inject(object: any, method: string, func: any) {
        const prev = object[method];
        this.injections.push({object, method, func: prev});
        object[method] = func;
    }

    injections_add() {
        const screen_unlock_fn = ScreenShield.prototype['deactivate'];
        this.inject(ScreenShield.prototype, 'deactivate', (args: any) => {
            screen_unlock_fn.apply(screenShield, [args]);
            this.update_display_configuration(true);
        });
    }

    injections_remove() {
        for (const {object, method, func} of this.injections.splice(0)) {
            object[method] = func;
        }
    }

    load_settings() {
        this.set_gap_inner(this.settings.gap_inner());
        this.set_gap_outer(this.settings.gap_outer());
        this.gap_inner_prev = this.gap_inner;
        this.gap_outer_prev = this.gap_outer;
        this.set_gap_outer_side(this.settings);

        this.column_size = this.settings.column_size() * this.dpi;
        this.row_size = this.settings.row_size() * this.dpi;
    }

    monitor_work_area(monitor: number): Rectangle {
        const meta = wom
            .get_active_workspace()
            .get_work_area_for_monitor(monitor);

        if (meta) return Rect.Rectangle.from_meta(meta as Rectangular);

        // Mutter reports no work area for a monitor that is mid-reconfiguration
        // or already gone. Fall back to the full monitor geometry so callers
        // still receive a usable rectangle.
        const geometry = display.get_monitor_geometry(monitor);

        if (geometry) return Rect.Rectangle.from_meta(geometry as Rectangular);

        return new Rect.Rectangle([0, 0, 0, 0]);
    }

    monitor_area(monitor: number): Rectangle | null {
        const rect = global.display.get_monitor_geometry(monitor);
        return rect ? Rect.Rectangle.from_meta(rect as Rectangular) : null;
    }

    on_active_workspace_changed() {
        this.register_fn(() => {
            this.exit_modes();

            const activate_window = (window: Window.ShellWindow) => {
                this.on_focused(window);
                window.activate(this, true);
                this.prev_focused = [null, window.entity];
            };

            const focused = this.focus_window();
            if (focused && focused.same_workspace()) {
                activate_window(focused);
                return;
            }

            // Activate the last-active window on workspace.
            const workspace_id = this.active_workspace();
            const active = this.workspace_active.get(workspace_id);
            if (active) {
                const window = this.windows.get(active);
                if (
                    window &&
                    window.meta.get_workspace().index() == workspace_id &&
                    !window.meta.minimized
                ) {
                    activate_window(window);
                    return;
                }
            }

            // If window was not found, activate the first window on workspace.
            const workspace = wom.get_workspace_by_index(workspace_id);
            if (workspace) {
                for (const win of workspace.list_windows()) {
                    const window = this.get_window(win);
                    if (window && !window.meta.minimized) {
                        activate_window(window);
                        return;
                    }
                }
            }
        });
    }

    on_destroy(win: Entity) {
        // Exit tiling adjustment mode on window destroy.
        if (this.tiler.window !== null && win == this.tiler.window)
            this.tiler.exit();

        const [prev_a, prev_b] = this.prev_focused;

        if (prev_a && Ecs.entity_eq(win, prev_a)) {
            this.prev_focused[0] = null;
        } else if (prev_b && Ecs.entity_eq(win, prev_b)) {
            this.prev_focused[1] = this.prev_focused[0];
            this.prev_focused[0] = null;
        }

        const window = this.windows.get(win);
        if (window) {
            window.destroying = true;
            window.disconnect_display_signals();

            const size_request = this.size_requests.get(window.meta);
            if (size_request) {
                GLib.source_remove(size_request);
                this.size_requests.delete(window.meta);
            }

            // Disconnect all signals on this window
            this.window_signals.take_with(win, signals => {
                for (const signal of signals) {
                    window.meta.disconnect(signal);
                }
            });
        }

        const deferred = this.deferred_tiles.get(win);
        if (deferred) {
            GLib.source_remove(deferred.id);
            this.deferred_tiles.delete(win);
        }

        if (this.auto_tiler) {
            const entity = this.auto_tiler.attached.get(win);
            if (entity) {
                const fork = this.auto_tiler.forest.forks.get(entity);
                if (fork?.right?.is_window(win)) {
                    const entity = fork.right.inner.entity;

                    this.windows.with(entity, sibling =>
                        sibling.activate(this)
                    );
                }
            }
        }

        if (this.auto_tiler) this.auto_tiler.detach_window(this, win);

        this.movements.remove(win);
        this.windows.remove(win);
        this.delete_entity(win);
    }

    on_display_move(_from_id: number, _to_id: number) {
        if (!this.auto_tiler) return;
    }

    /** Triggered when a window has been focused */
    on_focused(win: Window.ShellWindow) {
        this.workspace_active.set(this.active_workspace(), win.entity);

        this.size_signals_unblock(win);

        if (this.exception_selecting) {
            this.exception_add(win);
        }

        // Track history of focused windows, but do not permit duplicates.
        if (this.prev_focused[1] !== win.entity) {
            this.prev_focused[0] = this.prev_focused[1];
            this.prev_focused[1] = win.entity;
        }

        if (!Main.overview.animationInProgress) {
            this.unmaximize_workspace(win);

            this.show_border_on_focused();
            this.set_overlay(win);

            if (
                this.auto_tiler &&
                win.is_tilable(this) &&
                this.prev_focused[0] !== null
            ) {
                let prev = this.windows.get(this.prev_focused[0]);
                let is_attached = this.auto_tiler.attached.contains(
                    this.prev_focused[0]
                );

                if (
                    prev &&
                    prev !== win &&
                    is_attached &&
                    prev.actor_exists() &&
                    prev.name(this) !== win.name(this) &&
                    prev.workspace_id() === win.workspace_id()
                ) {
                    if (prev.rect().contains(win.rect())) {
                        if (prev.is_maximized()) {
                            prev.meta.set_unmaximize_flags
                                ? prev.meta.set_unmaximize_flags(
                                      Meta.MaximizeFlags.BOTH
                                  )
                                : prev.meta.unmaximize(Meta.MaximizeFlags.BOTH);
                        }
                    }
                }
            }
        }

        if (this.conf.log_on_focus) {
            let msg =
                `focused Window(${win.entity}) {\n` +
                `  class: "${win.identity(this)}",\n` +
                `  cmdline: ${win.cmdline()},\n` +
                `  monitor: ${win.meta.get_monitor()},\n` +
                `  name: ${win.name(this)},\n` +
                `  rect: ${win.rect().fmt()},\n` +
                `  workspace: ${win.workspace_id()},\n` +
                `  xid: ${win.xid()},\n`;

            if (this.auto_tiler) {
                msg += `  fork: (${this.auto_tiler.attached.get(win.entity)}),\n`;
            }

            log.debug(msg + '}');
        }
    }

    on_tile_attach(entity: Entity, window: Entity) {
        if (this.auto_tiler) {
            this.auto_tiler.attached.insert(window, entity);
        }
    }

    show_border_on_focused() {
        if (this.is_switching_workspace) {
            if (this.border_timeout) {
                GLib.source_remove(this.border_timeout);
                this.border_timeout = null;
            }

            this.border_timeout = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                250,
                () => {
                    this.is_switching_workspace = false;
                    this.show_border_on_focused();
                    this.border_timeout = null;
                    return GLib.SOURCE_REMOVE;
                }
            );
            return;
        }

        this.hide_all_borders();
        const focus = this.focus_window();
        if (focus) focus.show_border(this);
    }

    open_settings() {
        if (globalThis.MosaicExtension) {
            globalThis.MosaicExtension.openPreferences();
        }
    }

    toggle_indicator() {
        if (indicator) {
            indicator.visible = this.settings.show_indicator();
        }
    }

    hide_all_borders() {
        for (const win of this.windows.values()) {
            win.hide_border();
        }
    }

    destroy_all_borders() {
        this.hide_all_borders();
        for (const win of this.windows.values()) {
            if (win.border) {
                win.destroy();
            }
        }
        const group = global.window_group as any;
        for (let i = group.get_n_children() - 1; i >= 0; i--) {
            const child = group.get_child_at_index(i);
            const style = child?.style_class;
            if (typeof style === 'string' && style.includes('gnome-mosaic'))
                child.destroy();
        }
    }

    maximized_on_active_display(): boolean {
        const aws = this.workspace_id();
        for (const window of this.windows.values()) {
            if (!window.actor_exists()) continue;

            const wws = this.workspace_id(window);
            if (aws[0] === wws[0] && aws[1] === wws[1]) {
                if (window.is_maximized()) return true;
            }
        }

        return false;
    }

    on_gap_inner() {
        let current = this.settings.gap_inner();
        this.set_gap_inner(current);
        let prev_gap = this.gap_inner_prev / 4 / this.dpi;

        if (current != prev_gap) {
            this.update_inner_gap();
            Gio.Settings.sync();
        }
    }

    update_inner_gap() {
        if (this.auto_tiler) {
            for (const [entity] of this.auto_tiler.forest.toplevel.values()) {
                const fork = this.auto_tiler.forest.forks.get(entity);
                if (fork) {
                    this.auto_tiler.tile(this, fork, fork.area);
                }
            }
        } else {
            this.update_snapped();
        }
    }

    /** Unmaximize any maximized windows on the same workspace. */
    unmaximize_workspace(win: Window.ShellWindow) {
        if (this.auto_tiler) {
            let mon;
            let work;

            if (!win.is_tilable(this)) {
                return;
            }

            mon = win.meta.get_monitor();
            work = win.meta.get_workspace().index();

            for (const [, compare] of this.windows.iter()) {
                const is_same_space =
                    compare.meta.get_monitor() === mon &&
                    compare.meta.get_workspace().index() === work;

                if (
                    is_same_space &&
                    !this.contains_tag(compare.entity, Tags.Floating) &&
                    compare.is_maximized() &&
                    win.entity[0] !== compare.entity[0]
                ) {
                    if (compare.meta.set_unmaximize_flags)
                        compare.meta.set_unmaximize_flags(
                            Meta.MaximizeFlags.BOTH
                        );
                    else compare.meta.unmaximize(Meta.MaximizeFlags.BOTH);
                }
            }
        }
    }

    on_gap_outer() {
        let current = this.settings.gap_outer();
        this.set_gap_outer(current);

        let prev_gap = this.gap_outer_prev / 4 / this.dpi;
        let diff = current - prev_gap;

        if (diff != 0) {
            this.set_gap_outer(current);
            this.update_outer_gap();

            Gio.Settings.sync();
        }
    }

    on_gap_outer_side() {
        this.set_gap_outer_side(this.settings);
        this.update_outer_gap();

        Gio.Settings.sync();
    }

    update_outer_gap() {
        if (this.auto_tiler) {
            for (const f of this.auto_tiler.forest.forks.values()) {
                if (!f.is_toplevel) continue;

                const monitor = this.displays[1].has(f.monitor)
                    ? f.monitor
                    : this.displays[0];

                this.auto_tiler.update_toplevel(
                    this,
                    f,
                    monitor,
                    this.settings.smart_gaps()
                );
            }
        } else {
            this.update_snapped();
        }
    }

    /** Triggered when a grab operation has been ended */
    on_grab_end(meta: Meta.Window, op?: any) {
        let win = this.get_window(meta);

        if (win !== null) {
            win.grab = false;
        }

        this.finish_deferred_tiles();

        if (null === win || !win.is_tilable(this)) {
            this.unset_grab_op();
            return;
        }

        this.on_grab_end_(win, op);
        this.unset_grab_op();
    }

    on_grab_end_(win: Window.ShellWindow, op?: any) {
        this.moved_by_mouse = true;
        this.size_signals_unblock(win);

        if (win.meta && win.meta.minimized) {
            this.on_minimize(win);
            return;
        }

        if (win.is_maximized()) {
            return;
        }

        const grab_op = this.grab_op;

        if (!win) {
            log.error('an entity was dropped, but there is no window');
            return;
        }

        if (this.auto_tiler && op === undefined) {
            let mon = this.monitors.get(win.entity);
            if (mon) {
                let rect = win.meta.get_work_area_for_monitor(mon[0]);
                if (
                    rect &&
                    Rect.Rectangle.from_meta(rect).contains(cursor_rect())
                ) {
                    this.auto_tiler.reflow(this, win.entity);
                } else {
                    this.auto_tiler.on_drop(this, win, true);
                }
            }

            return;
        }

        if (!(grab_op && Ecs.entity_eq(grab_op.entity, win.entity))) {
            log.error(
                `grabbed entity is not the same as the one that was dropped`
            );
            return;
        }

        if (this.auto_tiler) {
            let crect = win.rect();
            const rect = grab_op.rect;
            if (is_move_op(op)) {
                const cmon = win.meta.get_monitor();
                const prev_mon = this.monitors.get(win.entity);
                const mon_drop = prev_mon ? prev_mon[0] !== cmon : false;

                this.monitors.insert(win.entity, [
                    win.meta.get_monitor(),
                    win.workspace_id(),
                ]);

                if (rect.x != crect.x || rect.y != crect.y) {
                    if (rect.contains(cursor_rect())) {
                        if (this.auto_tiler.attached.contains(win.entity)) {
                            this.auto_tiler.on_drop(this, win, mon_drop);
                        } else {
                            this.auto_tiler.reflow(this, win.entity);
                        }
                    } else {
                        this.auto_tiler.on_drop(this, win, mon_drop);
                    }
                }
            } else {
                const fork_entity = this.auto_tiler.attached.get(win.entity);
                if (fork_entity) {
                    const forest = this.auto_tiler.forest;
                    const fork = forest.forks.get(fork_entity);
                    if (fork) {
                        let top_level = forest.find_toplevel(
                            this.workspace_id()
                        );
                        if (top_level) {
                            crect.clamp(
                                (forest.forks.get(top_level) as Fork).area
                            );
                        }

                        const movements = grab_op.operation(crect);

                        if (this.movements_are_valid(win, movements)) {
                            for (const movement of movements) {
                                forest.resize(
                                    this,
                                    fork_entity,
                                    fork,
                                    win.entity,
                                    movement,
                                    crect
                                );
                            }
                            forest.arrange(this, fork.workspace);
                        } else {
                            forest.tile(this, fork, fork.area);
                        }
                    } else {
                        log.error(`no fork component found`);
                    }
                } else {
                    log.error(`no fork entity found`);
                }
            }
        } else if (this.settings.snap_to_grid()) {
            this.tiler.snap(win);
        }
    }

    previously_focused(active: Window.ShellWindow): null | Ecs.Entity {
        for (const id of [1, 0]) {
            const prev = this.prev_focused[id];
            if (prev && !Ecs.entity_eq(active.entity, prev)) {
                return prev;
            }
        }

        return null;
    }

    movements_are_valid(
        win: Window.ShellWindow,
        movements: movement.Movement[]
    ) {
        for (const movement of movements) {
            if ((movement & Movement.SHRINK) !== 0) {
                if ((movement & Movement.DOWN) !== 0) {
                    const w = this.focus_selector.up(this, win);
                    if (!w) return false;
                    const r = w.rect();
                    if (r.y + r.height > win.rect().y) return false;
                } else if ((movement & Movement.UP) !== 0) {
                    const w = this.focus_selector.down(this, win);
                    if (!w) return false;
                    const r = w.rect();
                    if (r.y + r.height < win.rect().y) return false;
                } else if ((movement & Movement.LEFT) !== 0) {
                    const w = this.focus_selector.right(this, win);
                    if (!w) return false;
                    const r = w.rect();
                    if (r.x + r.width < win.rect().x) return false;
                } else if ((movement & Movement.RIGHT) !== 0) {
                    const w = this.focus_selector.left(this, win);
                    if (!w) return false;
                    const r = w.rect();
                    if (r.x + r.width > win.rect().x) return false;
                }
            }
        }

        return true;
    }

    workspace_window_move(
        win: Window.ShellWindow,
        prev_monitor: number,
        next_monitor: number
    ) {
        const prev_area = win.meta.get_work_area_for_monitor(prev_monitor);
        const next_area = win.meta.get_work_area_for_monitor(next_monitor);

        if (prev_area && next_area) {
            // get the current window rect
            let rect = win.rect();

            let h_ratio: number = 1;
            let w_ratio: number = 1;

            h_ratio = next_area.height / prev_area.height;
            rect.height = rect.height * h_ratio;

            w_ratio = next_area.width / prev_area.width;
            rect.width = rect.width * w_ratio;

            if (next_area.x < prev_area.x) {
                rect.x =
                    ((next_area.x + rect.x - prev_area.x) / prev_area.width) *
                    next_area.width;
            } else if (next_area.x > prev_area.x) {
                rect.x =
                    (rect.x / prev_area.width) * next_area.width + next_area.x;
            }

            if (next_area.y < prev_area.y) {
                rect.y =
                    ((next_area.y + rect.y - prev_area.y) / prev_area.height) *
                    next_area.height;
            } else if (next_area.y > prev_area.y) {
                rect.y =
                    (rect.y / prev_area.height) * next_area.height +
                    next_area.y;
            }

            if (this.auto_tiler) {
                if (this.is_floating(win)) {
                    if (win.meta.set_unmaximize_flags)
                        win.meta.set_unmaximize_flags(Meta.MaximizeFlags.BOTH);
                    else win.meta.unmaximize(Meta.MaximizeFlags.BOTH);
                }

                this.register(Events.window_move(this, win, rect));
            } else {
                win.move(this, rect, () => {});
                // if the resulting dimensions of rect == next
                if (
                    rect.width == next_area.width &&
                    rect.height == next_area.height
                ) {
                    if (win.meta.set_maximize_flags)
                        win.meta.set_maximize_flags(Meta.MaximizeFlags.BOTH);
                    else win.meta.maximize(Meta.MaximizeFlags.BOTH);
                }
            }
        }
    }

    move_monitor(direction: Meta.DisplayDirection) {
        const win = this.focus_window();
        if (!win) return;

        const prev_monitor = win.meta.get_monitor();
        const next_monitor = Tiling.locate_monitor(win, direction);

        if (next_monitor !== null) {
            if (this.auto_tiler && !this.is_floating(win)) {
                win.ignore_detach = true;
                this.auto_tiler.detach_window(this, win.entity);
                this.auto_tiler.attach_to_workspace(this, win, [
                    next_monitor[0],
                    win.workspace_id(),
                ]);
            } else {
                this.workspace_window_move(win, prev_monitor, next_monitor[0]);
            }
        }

        win.activate_after_move = true;
    }

    /** Moves the focused window across workspaces and displays */
    move_workspace(direction: Meta.DisplayDirection) {
        const win = this.focus_window();
        if (!win) return;

        /** Move a window between workspaces */
        const workspace_move = (direction: Meta.MotionDirection) => {
            const ws = win.meta.get_workspace();
            let neighbor = ws.get_neighbor(direction);

            const last_window = (): boolean => {
                const last =
                    wom.get_n_workspaces() - 2 === ws.index() &&
                    ws.n_windows === 1;
                return last;
            };

            /** Places window onto the nearest window of a given workspace */
            const place_on_nearest_window = (
                auto_tiler: auto_tiler.AutoTiler,
                ws: Meta.Workspace,
                monitor: number
            ) => {
                const src = win.meta.get_frame_rect();

                auto_tiler.detach_window(this, win.entity);

                const index = ws.index();
                const coord: [number, number] = [src.x, src.y];

                let nearest_window = null;
                let nearest_distance = null;

                for (const [entity, window] of this.windows.iter()) {
                    const other_monitor = window.meta.get_monitor();
                    const other_index = window.meta.get_workspace().index();
                    if (
                        !this.contains_tag(entity, Tags.Floating) &&
                        other_monitor == monitor &&
                        other_index === index &&
                        !Ecs.entity_eq(win.entity, window.entity)
                    ) {
                        const other_rect = window.rect();
                        const other_coord: [number, number] = [
                            other_rect.x,
                            other_rect.y,
                        ];
                        const distance = Geom.distance(coord, other_coord);
                        if (
                            nearest_distance === null ||
                            nearest_distance > distance
                        ) {
                            nearest_window = window;
                            nearest_distance = distance;
                        }
                    }
                }

                if (nearest_window === null) {
                    auto_tiler.attach_to_workspace(this, win, [monitor, index]);
                } else {
                    auto_tiler.attach_to_window(this, nearest_window, win, {
                        src,
                    });
                }
            };

            const move_to_neighbor = (neighbor: Meta.Workspace) => {
                const monitor = win.meta.get_monitor();
                if (this.auto_tiler && win.is_tilable(this)) {
                    win.ignore_detach = true;

                    place_on_nearest_window(this.auto_tiler, neighbor, monitor);

                    if (win.meta.minimized) {
                        this.size_signals_block(win);
                        win.meta.change_workspace_by_index(
                            neighbor.index(),
                            false
                        );
                        this.size_signals_unblock(win);
                    }
                } else {
                    this.workspace_window_move(win, monitor, monitor);
                }

                this.workspace_active.set(neighbor.index(), win.entity);

                win.activate_after_move = true;
            };

            if (neighbor && neighbor.index() !== ws.index()) {
                move_to_neighbor(neighbor);
            } else if (
                direction === Meta.MotionDirection.DOWN &&
                !last_window()
            ) {
                if (this.settings.dynamic_workspaces()) {
                    neighbor = wom.append_new_workspace(
                        false,
                        global.get_current_time()
                    );
                } else {
                    return;
                }
            } else if (
                direction === Meta.MotionDirection.UP &&
                ws.index() === 0
            ) {
                if (this.settings.dynamic_workspaces()) {
                    // Add a new workspace, to push everyone to free up the first one
                    wom.append_new_workspace(false, global.get_current_time());

                    // Move everything one workspace down
                    this.on_workspace_modify(
                        () => true,
                        current => current + 1,
                        true
                    );

                    neighbor = wom.get_workspace_by_index(0);

                    if (!neighbor) return;

                    move_to_neighbor(neighbor);
                } else {
                    return;
                }
            } else {
                return;
            }

            this.size_signals_block(win);
            win.meta.change_workspace_by_index(neighbor.index(), true);
            neighbor.activate_with_focus(win.meta, global.get_current_time());
            this.size_signals_unblock(win);
        };

        switch (direction) {
            case Meta.DisplayDirection.DOWN:
                workspace_move(Meta.MotionDirection.DOWN);
                break;

            case Meta.DisplayDirection.UP:
                workspace_move(Meta.MotionDirection.UP);
                break;
        }
    }

    /** Triggered when a grab operation has been started */
    on_grab_start(meta: null | Meta.Window, op: any) {
        if (!meta) return;
        let win = this.get_window(meta);
        if (win) {
            win.grab = true;

            if (win.is_tilable(this)) {
                let entity = win.entity;
                let rect = win.rect();

                this.unset_grab_op();

                this.grab_op = new GrabOp.GrabOp(entity, rect);

                this.size_signals_block(win);

                /** Display an overlay indicating where the window will be placed if dropped */

                if (
                    overview.visible ||
                    !win ||
                    is_keyboard_op(op) ||
                    is_resize_op(op)
                )
                    return;

                const workspace = this.active_workspace();
                let is_sibling: Entity | null;

                if (this.drag_signal) {
                    GLib.source_remove(this.drag_signal);
                    this.drag_signal = null;
                }
                this.drag_signal = GLib.timeout_add(
                    GLib.PRIORITY_LOW,
                    200,
                    () => {
                        this.overlay.visible = false;

                        if (
                            !win ||
                            !this.auto_tiler ||
                            !this.grab_op ||
                            this.grab_op.entity !== entity
                        ) {
                            this.drag_signal = null;
                            return false;
                        }

                        const [cursor, monitor] = this.cursor_status();

                        let attach_to = null;
                        for (const found of this.windows_at_pointer(
                            cursor,
                            monitor,
                            workspace
                        )) {
                            if (
                                found != win &&
                                this.auto_tiler.attached.contains(found.entity)
                            ) {
                                attach_to = found;
                                break;
                            }
                        }

                        const fork = this.auto_tiler.get_parent_fork(entity);
                        if (!fork) return true;

                        let windowless =
                            this.auto_tiler.largest_on_workspace(
                                this,
                                monitor,
                                workspace
                            ) === null;

                        if (attach_to === null) {
                            if (
                                fork.left.inner.kind === 2 &&
                                fork.right?.inner.kind === 2
                            ) {
                                let attaching = fork.left.is_window(entity)
                                    ? fork.right.inner.entity
                                    : fork.left.inner.entity;

                                attach_to = this.windows.get(attaching);
                            }
                        }

                        let area, monitor_attachment;

                        if (windowless) {
                            [area, monitor_attachment] = [
                                this.monitor_work_area(monitor),
                                true,
                            ];
                            const gaps = this.outer_gaps();
                            area.x += gaps.left;
                            area.y += gaps.top;
                            area.width -= gaps.left + gaps.right;
                            area.height -= gaps.top + gaps.bottom;
                        } else if (attach_to) {
                            is_sibling = this.auto_tiler.windows_are_siblings(
                                entity,
                                attach_to.entity
                            );

                            [area, monitor_attachment] = is_sibling
                                ? [fork.area, false]
                                : [attach_to.meta.get_frame_rect(), false];
                        } else {
                            return true;
                        }

                        const result = monitor_attachment
                            ? null
                            : auto_tiler.cursor_placement(area, cursor);

                        if (!result) {
                            this.overlay.visible = true;
                            this.set_overlay(attach_to ?? win, area);

                            return true;
                        }

                        const {orientation, swap} = result;
                        const half_width = area.width / 2;
                        const half_height = area.height / 2;
                        let default_area: [number, number, number, number] =
                            orientation === Lib.Orientation.HORIZONTAL
                                ? swap
                                    ? [area.x, area.y, half_width, area.height]
                                    : [
                                          area.x + half_width,
                                          area.y,
                                          half_width,
                                          area.height,
                                      ]
                                : swap
                                  ? [area.x, area.y, area.width, half_height]
                                  : [
                                        area.x,
                                        area.y + half_height,
                                        area.width,
                                        half_height,
                                    ];
                        let new_area: [number, number, number, number] =
                            default_area;

                        if (is_sibling) {
                            new_area = this.ratiod_fork_area(
                                area,
                                swap,
                                fork,
                                orientation
                            );
                        }

                        this.overlay.visible = true;
                        this.set_overlay(
                            attach_to ?? win,
                            new Rect.Rectangle(new_area)
                        );

                        return true;
                    }
                );
            }
        }
    }

    ratiod_fork_area(
        area: Rectangular,
        swap: boolean,
        fork: Fork,
        orientation: Lib.Orientation
    ): [number, number, number, number] {
        const left = fork.area_of_left(this);
        const isHorizontal = fork.is_horizontal();

        if (orientation === Lib.Orientation.HORIZONTAL && isHorizontal) {
            const x = swap ? left.x : area.x + left.width + this.gap_inner;
            const y = area.y;
            const width = swap
                ? left.width
                : area.width - left.width - this.gap_inner;
            const height = left.height;
            return [x, y, width, height];
        } else if (orientation === Lib.Orientation.VERTICAL && !isHorizontal) {
            const x = area.x;
            const y = swap ? left.y : area.y + left.height + this.gap_inner;
            const width = left.width;
            const height = swap
                ? left.height + this.gap_inner_half
                : area.height - left.height - this.gap_inner;
            return [x, y, width, height];
        } else if (
            orientation === Lib.Orientation.HORIZONTAL &&
            !isHorizontal
        ) {
            const ratio = left.height / area.height;
            const width = area.width * ratio;
            const x = swap ? area.x : area.x + width;
            const newWidth = swap ? width : area.width - width;
            return [x, area.y, newWidth, area.height];
        } else if (orientation === Lib.Orientation.VERTICAL && isHorizontal) {
            const ratio = left.width / area.width;
            const height = area.height * ratio;
            const y = swap ? area.y : area.y + height;
            const newHeight = swap ? height : area.height - height;
            return [area.x, y, area.width, newHeight];
        }

        return [area.x, area.y, area.width, area.height];
    }

    /** Handle window maximization notifications */
    on_maximize(win: Window.ShellWindow) {
        if (win.is_maximized()) {
            // Raise maximized to top so stacks won't appear over them.
            const actor = win.meta.get_compositor_private();
            if (actor) global.window_group.set_child_above_sibling(actor, null);

            this.on_monitor_changed(win, (_cfrom, cto, workspace) => {
                if (win) {
                    win.ignore_detach = true;
                    this.monitors.insert(win.entity, [cto, workspace]);
                    this.auto_tiler?.detach_window(this, win.entity);
                }
            });
        } else {
            // Retile on unmaximize after waiting for other events to complete, such as animations
            this.register_fn(() => {
                if (this.auto_tiler) {
                    let fork_ent = this.auto_tiler.attached.get(win.entity);
                    if (fork_ent) {
                        let fork = this.auto_tiler.forest.forks.get(fork_ent);
                        if (fork) this.auto_tiler.tile(this, fork, fork.area);
                    }
                }
            });
        }
    }

    /** Handle window minimization notifications */
    on_minimize(win: Window.ShellWindow) {
        if (this.focus_window() == win && this.settings.active_hint()) {
            if (win.meta.minimized) {
                win.hide_border();
            } else {
                this.show_border_on_focused();
            }
        }

        if (this.auto_tiler) {
            if (win.meta.minimized) {
                const attached = this.auto_tiler.attached.get(win.entity);
                if (!attached) return;

                const fork = this.auto_tiler.forest.forks.get(attached);
                if (!fork) return;

                let attachment: boolean | number;
                attachment = fork.left.is_window(win.entity);

                win.was_attached_to = [attached, attachment];
                this.auto_tiler.detach_window(this, win.entity);
            } else if (!this.contains_tag(win.entity, Tags.Floating)) {
                if (win.was_attached_to) {
                    const [entity, attachment] = win.was_attached_to;
                    delete win.was_attached_to;

                    const tiler = this.auto_tiler;

                    const fork = tiler.forest.forks.get(entity);
                    const [win_monitor, win_workspace] = this.workspace_id(win);
                    const expected_workspace = this.should_ignore_workspace(
                        win_monitor
                    )
                        ? 0
                        : win_workspace;
                    if (
                        fork &&
                        fork.monitor === win_monitor &&
                        fork.workspace === expected_workspace
                    ) {
                        if (typeof attachment === 'boolean') {
                            tiler.forest.attach_fork(
                                this,
                                fork,
                                win.entity,
                                attachment
                            );
                            if (
                                fork.is_toplevel &&
                                fork.smart_gapped &&
                                fork.right
                            ) {
                                fork.smart_gapped = false;
                                const rect = this.monitor_work_area(
                                    fork.monitor
                                );
                                rect.x += this.gap_outer;
                                rect.y += this.gap_outer;
                                rect.width -= this.gap_outer * 2;
                                rect.height -= this.gap_outer * 2;
                                fork.set_area(rect);
                            }
                            tiler.tile(this, fork, fork.area);
                            return;
                        }
                    }
                }

                this.auto_tiler.auto_tile(this, win, false);
            }
        }
    }

    /** Handles the event of a window moving from one monitor to another. */
    on_monitor_changed(
        win: Window.ShellWindow,
        func: (
            exp_mon: null | number,
            act_mon: number,
            act_work: number
        ) => void
    ) {
        const actual_monitor = win.meta.get_monitor();
        const actual_workspace = win.workspace_id();
        const monitor = this.monitors.get(win.entity);

        if (monitor) {
            const [expected_monitor, expected_workspace] = monitor;
            if (
                expected_monitor != actual_monitor ||
                actual_workspace != expected_workspace
            ) {
                func(expected_monitor, actual_monitor, actual_workspace);
            }
        } else {
            func(null, actual_monitor, actual_workspace);
        }
    }

    on_overview_shown() {
        this.exit_modes();
        this.unset_grab_op();
    }

    on_show_window_titles() {
        const show_title = this.settings.show_title();

        if (indicator) {
            indicator.toggle_titles.setToggleState(show_title);
        }

        for (const window of this.windows.values()) {
            if (window.is_client_decorated()) continue;

            if (show_title) {
                window.decoration_show(this);
            } else {
                window.decoration_hide(this);
            }
        }
    }

    on_smart_gap() {
        if (this.auto_tiler) {
            const smart_gaps = this.settings.smart_gaps();
            for (const [
                entity,
                [mon],
            ] of this.auto_tiler.forest.toplevel.values()) {
                const node = this.auto_tiler.forest.forks.get(entity);
                if (node?.right === null) {
                    this.auto_tiler.update_toplevel(
                        this,
                        node,
                        mon,
                        smart_gaps
                    );
                }
            }
        }
    }

    on_window_create(window: Meta.Window, actor: Clutter.Actor) {
        let win = this.get_window(window);
        if (win) {
            const entity = win.entity;
            actor.connect('destroy', () => {
                if (win && win.border) {
                    win.border.destroy();
                    win.border = null;
                }

                this.on_destroy(entity);

                return false;
            });

            if (win.is_tilable(this)) {
                this.connect_window(win);
            }
        }
    }

    on_workspace_added(_number: number) {
        this.ignore_display_update = true;
        this.sync_workspace_indices();
    }

    /** Handle workspace change events */
    on_workspace_changed(win: Window.ShellWindow) {
        if (this.auto_tiler && !this.contains_tag(win.entity, Tags.Floating)) {
            const id = this.workspace_id(win);
            const prev_id = this.monitors.get(win.entity);
            if (!prev_id || id[0] != prev_id[0] || id[1] != prev_id[1]) {
                win.ignore_detach = true;
                this.monitors.insert(win.entity, id);
                if (win.is_tilable(this)) {
                    this.auto_tiler.detach_window(this, win.entity);
                    this.auto_tiler.attach_to_workspace(this, win, id);
                }
            }

            if (win.meta.minimized) {
                this.size_signals_block(win);
                win.meta.unminimize();
                this.size_signals_unblock(win);
            }
        }
    }

    /** Refresh the cached workspace indices. */
    sync_workspace_indices() {
        this.workspace_indices.clear();
        for (const [, ws] of iter_workspaces(wom)) {
            this.workspace_indices.set(ws, ws.index());
        }
    }

    /** Remap all layouts in one pass: GNOME emits one index notification per
     * workspace before `workspaces-reordered`, so per-signal remaps cascade. */
    on_workspaces_reordered() {
        const previous = this.workspace_indices;
        const current = new Map<Meta.Workspace, number>();
        const remap = new Map<number, number>();

        for (const [, ws] of iter_workspaces(wom)) {
            const index = ws.index();
            current.set(ws, index);

            const old_index = previous.get(ws);
            if (old_index !== undefined && old_index !== index) {
                remap.set(old_index, index);
            }
        }

        this.workspace_indices = current;

        if (remap.size === 0) return;

        this.on_workspace_modify(
            index => remap.has(index),
            index => remap.get(index)!
        );
    }

    on_workspace_modify(
        condition: (current: number) => boolean,
        modify: (current: number) => number,
        change_workspace: boolean = false
    ) {
        function window_move(ext: Ext, entity: Entity, ws: WorkspaceID) {
            if (change_workspace) {
                const window = ext.windows.get(entity);
                if (
                    !window ||
                    !window.actor_exists() ||
                    window.meta.is_on_all_workspaces()
                )
                    return;

                ext.size_signals_block(window);
                window.meta.change_workspace_by_index(ws, false);
                ext.size_signals_unblock(window);
            }
        }

        if (this.auto_tiler) {
            for (const [
                entity,
                monitor,
            ] of this.auto_tiler.forest.toplevel.values()) {
                if (condition(monitor[1])) {
                    const value = modify(monitor[1]);
                    monitor[1] = value;
                    let fork = this.auto_tiler.forest.forks.get(entity);
                    if (fork) {
                        fork.workspace = value;
                        for (const child of this.auto_tiler.forest.iter(
                            entity
                        )) {
                            if (child.inner.kind === 1) {
                                fork = this.auto_tiler.forest.forks.get(
                                    child.inner.entity
                                );
                                if (fork) fork.workspace = value;
                            } else if (child.inner.kind === 2) {
                                window_move(this, child.inner.entity, value);
                            }
                        }
                    }
                }
            }

            // Fix phantom apps in dash
            for (const window of this.windows.values()) {
                if (!window.actor_exists())
                    this.auto_tiler.detach_window(this, window.entity);
            }
        } else {
            let to_delete = new Array();

            for (const [entity, window] of this.windows.iter()) {
                if (!window.actor_exists()) {
                    to_delete.push(entity);
                    continue;
                }

                const ws = window.workspace_id();
                if (condition(ws)) {
                    window_move(this, entity, modify(ws));
                }
            }

            for (const e of to_delete) this.delete_entity(e);
        }
    }

    on_workspace_removed(number: number) {
        this.on_workspace_modify(
            current => current > number,
            prev => prev - 1
        );
        this.sync_workspace_indices();
    }

    set_gap_inner(gap: number) {
        this.gap_inner_prev = this.gap_inner;
        this.gap_inner = gap * 4 * this.dpi;
        this.gap_inner_half = this.gap_inner / 2;
    }

    set_gap_outer(gap: number) {
        this.gap_outer_prev = this.gap_outer;
        this.gap_outer = gap * 4 * this.dpi;
    }

    set_gap_outer_side(settings: Settings.ExtensionSettings) {
        this.set_gap_outer_top(settings.gap_outer_top());
        this.set_gap_outer_right(settings.gap_outer_right());
        this.set_gap_outer_bottom(settings.gap_outer_bottom());
        this.set_gap_outer_left(settings.gap_outer_left());
    }

    set_gap_outer_top(gap: number) {
        this.gap_outer_top = gap * 4 * this.dpi;
    }

    set_gap_outer_right(gap: number) {
        this.gap_outer_right = gap * 4 * this.dpi;
    }

    set_gap_outer_bottom(gap: number) {
        this.gap_outer_bottom = gap * 4 * this.dpi;
    }

    set_gap_outer_left(gap: number) {
        this.gap_outer_left = gap * 4 * this.dpi;
    }

    /**
     * Effective outer gap for each side, in pixels. A side configured
     * with 0 falls back to the uniform gap_outer value.
     */
    outer_gaps(): {
        top: number;
        right: number;
        bottom: number;
        left: number;
    } {
        const gap = this.gap_outer;
        return {
            top: this.gap_outer_top > 0 ? this.gap_outer_top : gap,
            right: this.gap_outer_right > 0 ? this.gap_outer_right : gap,
            bottom: this.gap_outer_bottom > 0 ? this.gap_outer_bottom : gap,
            left: this.gap_outer_left > 0 ? this.gap_outer_left : gap,
        };
    }

    async set_overlay(win: Window.ShellWindow, area?: Rectangular) {
        const rect = area ?? win.rect();

        this.overlay.x = rect.x;
        this.overlay.y = rect.y;
        this.overlay.width = rect.width;
        this.overlay.height = rect.height;

        // Skip radii capture for better performance
        if (!this.overlay.visible) return;

        const radii = win.meta.is_fullscreen()
            ? undefined
            : await getBorderRadii(
                  win.meta.get_compositor_private() as Meta.WindowActor
              );
        const radii_values =
            radii?.map(v => `${v}px`).join(' ') || '0px 0px 0px 0px';
        if (this.overlay) {
            this.overlay.set_style(
                `border-radius: ${radii_values};` +
                    `background-color: ${utils.get_accent_colors(ext?.settings)[0]};`
            );
        }
    }

    /** Begin listening for signals from windows, and add any pre-existing windows. */
    signals_attach() {
        // this.conf_watch = this.attach_config();

        this.tiler.queue.start(100, movement => {
            movement();
            return true;
        });

        const workspace_manager = wom;

        this.sync_workspace_indices();

        this.connect(display, 'workareas-changed', () => {
            this.update_display_configuration(true);
        });

        this.size_changed_signal = this.connect(
            wim,
            'size-change',
            (_, actor, event, _before, _after) => {
                if (this.auto_tiler) {
                    let win = this.get_window(actor.get_meta_window());
                    if (!win) return;

                    if (
                        event === Meta.SizeChange.MAXIMIZE ||
                        event === Meta.SizeChange.UNMAXIMIZE
                    ) {
                        this.register(
                            Events.window_event(win, WindowEvent.Maximize)
                        );
                    } else {
                        this.register(
                            Events.window_event(win, WindowEvent.Fullscreen)
                        );
                    }
                }
            }
        );

        this.connect(this.settings.ext, 'changed', (_s, key: string) => {
            switch (key) {
                case 'active-hint':
                    this.show_border_on_focused();
                    break;
                case 'gap-inner':
                    this.on_gap_inner();
                    break;
                case 'gap-outer':
                    this.on_gap_outer();
                    break;
                case 'gap-outer-top':
                case 'gap-outer-right':
                case 'gap-outer-bottom':
                case 'gap-outer-left':
                    this.on_gap_outer_side();
                    break;
                case 'show-title':
                    this.on_show_window_titles();
                    break;
                case 'smart-gaps':
                    this.on_smart_gap();
                    this.show_border_on_focused();
                    break;
                case 'show-skip-taskbar':
                    if (this.settings.show_skiptaskbar()) {
                        _show_skip_taskbar_windows(this);
                    } else {
                        _hide_skip_taskbar_windows();
                    }
                case 'show-indicator':
                    this.toggle_indicator();
            }
        });

        if (this.settings.mutter) {
            this.connect(
                this.settings.mutter,
                'changed::workspaces-only-on-primary',
                () => {
                    this.register(Events.global(GlobalEvent.MonitorsChanged));
                }
            );
        }

        this.connect(layoutManager, 'monitors-changed', () => {
            this.register(Events.global(GlobalEvent.MonitorsChanged));
        });

        this.connect(sessionMode, 'updated', () => {
            if (indicator) {
                indicator.visible = !sessionMode.isLocked;
            }

            if (sessionMode.isLocked) {
                this.exit_modes();
            }
        });

        this.connect(overview, 'showing', () => {
            this.register(Events.global(GlobalEvent.OverviewShown));
        });

        this.connect(overview, 'hiding', () => {
            this.register(Events.global(GlobalEvent.OverviewHidden));
        });

        this.connect(overview, 'hidden', () => {
            const window = this.focus_window();
            if (window) {
                this.on_focused(window);
            }
        });

        // We have to connect this signal in an idle_add; otherwise work areas stop being calculated
        this.register_fn(() => {
            if (screenShield?.locked) this.update_display_configuration(false);

            this.connect(display, 'notify::focus-window', () => {
                // Disallow refocus if a modal window is active
                if (Main.modalCount !== 0) {
                    const {actor} = Main.modalActorFocusStack[0];
                    if (actor.style_class !== 'switcher-popup') {
                        return;
                    }
                }

                const refocus_tiled_window = () => {
                    // Re-focus a window that was unfocused.
                    let window: Window.ShellWindow | null = null;
                    const [x, y] = this.prev_focused;

                    if (y) {
                        window = this.windows.get(y);
                    }

                    if (window === null && x) {
                        window = this.windows.get(x);
                    }

                    if (
                        window &&
                        window.same_monitor() &&
                        window.same_workspace() &&
                        !window.meta.minimized
                    ) {
                        window.activate(this, false);
                    } else {
                        this.hide_all_borders();
                    }
                };

                // Delay in case the focused window was not focused yet.
                // Note: Fixes Intellij IDE windows.
                this.register_fn(() => {
                    let meta_window = global.display.get_focus_window();

                    if (meta_window) {
                        // Desktop icon extensions initially map their desktop surface as a
                        // normal window and only mark it as a desktop afterwards. It may
                        // therefore already have a ShellWindow entry by the time it receives
                        // focus, so check for desktop surfaces before consulting our window
                        // table.
                        if (this.auto_tiler && is_desktop_window(meta_window)) {
                            refocus_tiled_window();
                            return;
                        }

                        const shell_window = this.get_window(meta_window);

                        if (shell_window) {
                            // Avoid re-focusing a window that's already focused.
                            if (
                                shell_window.entity !== this.prev_focused[1] &&
                                !shell_window.meta.minimized
                            ) {
                                this.on_focused(shell_window);
                            }
                        } else if (!meta_window.is_override_redirect()) {
                            // This section fixes Steam's sub-menus.
                            meta_window.activate(global.get_current_time());
                        }
                    } else if (this.auto_tiler) {
                        refocus_tiled_window();
                    }
                });

                return false;
            });

            const window = this.focus_window();
            if (window) {
                this.on_focused(window);
            }

            return false;
        });

        this.connect(display, 'window_created', (_, window: Meta.Window) => {
            this.register({tag: 3, window});
        });

        this.connect(display, 'grab-op-begin', (_display, win, op) => {
            this.on_grab_start(win, op);
        });

        this.connect(display, 'grab-op-end', (_display, win, op) => {
            this.register_fn(() => this.on_grab_end(win, op));
        });

        this.connect(overview, 'window-drag-begin', (_, win) => {
            this.on_grab_start(win, 1);
        });

        this.connect(overview, 'window-drag-end', (_, win) => {
            this.register_fn(() => this.on_grab_end(win));
        });

        this.connect(overview, 'window-drag-cancelled', () => {
            this.unset_grab_op();
        });

        this.connect(wim, 'switch-workspace', () => {
            this.hide_all_borders();
            this.is_switching_workspace = true;

            if (this.border_timeout) {
                GLib.source_remove(this.border_timeout);
                this.border_timeout = null;
            }

            this.border_timeout = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                1000,
                () => {
                    this.is_switching_workspace = false;
                    this.border_timeout = null;
                    return GLib.SOURCE_REMOVE;
                }
            );
        });

        this.connect(workspace_manager, 'active-workspace-changed', () => {
            this.on_active_workspace_changed();
        });

        this.connect(workspace_manager, 'workspace-removed', (_, number) => {
            this.on_workspace_removed(number);
        });

        this.connect(workspace_manager, 'workspace-added', (_, number) => {
            this.on_workspace_added(number);
        });

        this.connect(workspace_manager, 'workspaces-reordered', () => {
            this.on_workspaces_reordered();
        });

        // Bind show desktop and remove the active hint
        this.connect(workspace_manager, 'showing-desktop-changed', () => {
            this.hide_all_borders();
            this.prev_focused = [null, null];
        });

        if (this.settings.int) {
            this.connect(this.settings.int, 'changed::gtk-theme', () => {
                this.register(Events.global(GlobalEvent.GtkThemeChanged));
            });
        }

        if (this.settings.shell) {
            this.connect(this.settings.shell, 'changed::name', () => {
                this.register(Events.global(GlobalEvent.GtkShellChanged));
            });
        }

        this.connect(
            St.ThemeContext.get_for_stage(global.stage),
            'notify::scale-factor',
            () => this.update_scale()
        );

        // Modes

        if (this.settings.tile_by_default() && !this.auto_tiler) {
            this.auto_tiler = new auto_tiler.AutoTiler(
                new Forest.Forest().connect_on_attach(
                    this.on_tile_attach.bind(this)
                ),
                this.register_storage<Entity>()
            );
        }

        // Post-init

        if (this.init) {
            for (const window of this.tab_list(Meta.TabList.NORMAL, null)) {
                this.register({tag: 3, window: window.meta});
            }

            this.register_fn(() => (this.init = false));
        }
    }

    signals_remove() {
        for (const [object, signals] of this.signals) {
            for (const signal of signals) {
                object.disconnect(signal);
            }
        }

        if (this.conf_watch) {
            this.conf_watch[0].disconnect(this.conf_watch[1]);
            this.conf_watch = null;
        }

        this.tiler.queue.stop();

        this.signals.clear();
    }

    timeouts_remove() {
        const timeoutProps: (keyof this)[] = [
            'schedule_idle_timeout',
            'drag_signal',
            'workareas_update',
            'displays_updating',
            'exception_select_timeout',
            'border_timeout',
        ];

        for (const prop of timeoutProps) {
            const timeout = this[prop] as number | null;
            if (timeout) {
                GLib.source_remove(timeout);
                this[prop] = null as any;
            }
        }

        for (const [, id] of this.size_requests) {
            GLib.source_remove(id);
        }
        this.size_requests.clear();

        for (const window of this.windows.values()) {
            window.timeouts_remove();
            window.disconnect_display_signals();
        }

        for (const [, entry] of this.deferred_tiles) {
            GLib.source_remove(entry.id);
        }
        this.deferred_tiles.clear();

        if (this.migration_exec) {
            this.migration_exec.stop();
            this.migration_exec = null;
        }

        for (const [entity, _] of this.window_signals.iter()) {
            const window = this.windows.get(entity);
            if (!window) continue;

            this.window_signals.take_with(entity, signals => {
                for (const signal of signals) {
                    window.meta.disconnect(signal);
                }
            });
        }
    }

    size_changed_block() {
        utils.block_signal(wim, this.size_changed_signal);
    }

    size_changed_unblock() {
        utils.unblock_signal(wim, this.size_changed_signal);
    }

    size_signals_block(win: Window.ShellWindow) {
        this.add_tag(win.entity, Tags.Blocked);
    }

    size_signals_unblock(win: Window.ShellWindow) {
        this.delete_tag(win.entity, Tags.Blocked);
    }

    // Snaps all windows to the window grid
    snap_windows() {
        for (const window of this.windows.values()) {
            if (window.is_tilable(this)) this.tiler.snap(window);
        }
    }

    /** Switch to a workspace by its index */
    switch_to_workspace(id: number) {
        this.workspace_by_id(id)?.activate(global.get_current_time());
    }

    tab_list(
        tablist: number,
        workspace: Meta.Workspace | null
    ): Array<Window.ShellWindow> {
        const windows = display.get_tab_list(tablist, workspace);

        const matched = new Array();

        for (const window of windows) {
            const win = this.get_window(window);
            if (win) matched.push(win);
        }

        return matched;
    }

    *tiled_windows(): IterableIterator<Entity> {
        for (const entity of this.entities()) {
            if (this.contains_tag(entity, Tags.Tiled)) {
                yield entity;
            }
        }
    }

    /// If the auto-tilable status of a window has changed, detach or attach the window.
    tiling_config_reapply() {
        if (this.auto_tiler) {
            const at = this.auto_tiler;
            for (const [entity, window] of this.windows.iter()) {
                const attachment = at.attached.get(entity);
                if (window.is_tilable(this)) {
                    if (!attachment) {
                        at.auto_tile(this, window, this.init);
                    }
                } else if (attachment) {
                    at.detach_window(this, entity);
                }
            }
        }
    }

    toggle_tiling() {
        if (this.settings.tile_by_default()) {
            this.auto_tile_off();
        } else {
            this.auto_tile_on();
        }
    }

    auto_tile_off() {
        this.settings.set_edge_tiling(true);
        this.hide_all_borders();

        if (this.auto_tiler) {
            this.unregister_storage(this.auto_tiler.attached);
            this.auto_tiler.destroy(this);
            this.auto_tiler = null;
            this.settings.set_tile_by_default(false);

            if (indicator) indicator.set_active(false);
        }
    }

    auto_tile_on(restored = false) {
        this.settings.set_edge_tiling(false);
        this.hide_all_borders();

        if (indicator) indicator.set_active(true);

        const original = this.active_workspace();

        if (!restored) {
            let tiler = new auto_tiler.AutoTiler(
                new Forest.Forest().connect_on_attach(
                    this.on_tile_attach.bind(this)
                ),
                this.register_storage()
            );

            this.auto_tiler = tiler;

            this.settings.set_tile_by_default(true);

            for (const window of this.windows.values()) {
                if (window.is_tilable(this)) {
                    let actor = window.meta.get_compositor_private();
                    if (actor) {
                        if (!window.meta.minimized) {
                            tiler.auto_tile(this, window, true);
                        }
                    }
                }
            }

            this.register_fn(() => this.switch_to_workspace(original));
        } else if (this.auto_tiler) {
            this.auto_tiler.forest.connect_on_attach(
                this.on_tile_attach.bind(this)
            );
        }
    }

    /** Calls a function once windows are no longer queued for movement. */
    schedule_idle(func: () => boolean): boolean {
        if (!this.movements.is_empty()) {
            if (this.schedule_idle_timeout) {
                GLib.source_remove(this.schedule_idle_timeout);
                this.schedule_idle_timeout = null;
            }
            this.schedule_idle_timeout = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                100,
                () => {
                    if (!this.movements.is_empty()) return true;
                    const id = this.schedule_idle_timeout;
                    this.schedule_idle_timeout = null;
                    const cont = func();
                    if (cont && this.schedule_idle_timeout === null) {
                        this.schedule_idle_timeout = id;
                    }
                    return cont;
                }
            );
        } else {
            func();
        }
        return false;
    }

    should_ignore_workspace(monitor: number): boolean {
        return (
            this.settings.workspaces_only_on_primary() &&
            monitor !== global.display.get_primary_monitor()
        );
    }

    unset_grab_op() {
        if (this.drag_signal !== null) {
            this.overlay.visible = false;
            GLib.source_remove(this.drag_signal);
            this.drag_signal = null;
        }

        if (this.grab_op !== null) {
            let window = this.windows.get(this.grab_op.entity);
            if (window) this.size_signals_unblock(window);
            this.grab_op = null;
        }

        this.moved_by_mouse = false;
    }

    update_display_configuration_before() {}

    update_display_configuration(workareas_only: boolean) {
        if (!this.auto_tiler || sessionMode.isLocked) return;

        if (this.ignore_display_update) {
            this.ignore_display_update = false;
            return;
        }

        // Ignore the update if there are no monitors to assign to
        if (layoutManager.monitors.length === 0) return;

        const primary_display = global.display.get_primary_monitor();

        const primary_display_ready = (ext: Ext): boolean => {
            const area = global.display.get_monitor_geometry(primary_display);
            const work_area = ext.monitor_work_area(primary_display);

            if (!area || !work_area) return false;

            return !(
                area.width === work_area.width &&
                area.height === work_area.height
            );
        };

        function displays_ready(): boolean {
            const monitors = global.display.get_n_monitors();

            if (monitors === 0) return false;

            for (let i = 0; i < monitors; i += 1) {
                const display = global.display.get_monitor_geometry(i);

                if (!display) return false;

                if (display.width < 1 || display.height < 1) return false;
            }

            return true;
        }

        if (!displays_ready() || !primary_display_ready(this)) {
            if (this.displays_updating !== null) return;
            if (this.workareas_update !== null) {
                GLib.source_remove(this.workareas_update);
                this.workareas_update = null;
            }

            this.workareas_update = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                500,
                () => {
                    this.register_fn(() => {
                        this.update_display_configuration(workareas_only);
                    });

                    this.workareas_update = null;

                    return false;
                }
            );

            return;
        }

        // Update every tree on each display with the new dimensions
        const update_tiling = () => {
            if (!this.auto_tiler) return;

            for (const f of this.auto_tiler.forest.forks.values()) {
                if (!f.is_toplevel) continue;

                // A fork whose monitor is gone has not been re-homed yet. Hold
                // it on the primary's work area until its migration runs,
                // rather than reading geometry for a monitor that no longer
                // exists.
                const monitor = this.displays[1].has(f.monitor)
                    ? f.monitor
                    : this.displays[0];

                const display = this.monitor_work_area(monitor);

                if (display) {
                    const area = new Rect.Rectangle([
                        display.x,
                        display.y,
                        display.width,
                        display.height,
                    ]);

                    f.smart_gapped = false;
                    f.set_area(area.clone());
                    this.auto_tiler.update_toplevel(
                        this,
                        f,
                        monitor,
                        this.settings.smart_gaps()
                    );
                }
            }
        };

        const apply_migrations = (batch: Migration[]) => {
            if (this.migration_exec) {
                this.migration_exec.stop();
                this.migration_exec = null;
            }

            if (batch.length === 0) {
                update_tiling();
                return;
            }

            const runner = new exec.OnceExecutor<Migration, Migration[]>(batch);
            this.migration_exec = runner;

            runner.start(
                500,
                ([fork, new_monitor, new_workspace, work_area]) => {
                    fork.migrate(
                        this,
                        forest,
                        work_area,
                        new_monitor,
                        new_workspace
                    );
                    fork.set_ratio(fork.length() / 2);

                    return true;
                },
                () => {
                    // Appending workspaces sets `ignore_display_update`, which
                    // would otherwise swallow the `workareas-changed` that our
                    // own workspace growth emits.
                    this.ignore_display_update = false;
                    update_tiling();
                }
            );
        };

        const [old_primary, old_displays] = this.displays;

        // Fetch a new list of monitors
        const updated = new Map<MonitorID, Display>();

        for (const monitor of layoutManager.monitors) {
            const mon = monitor as Monitor;

            const area = new Rect.Rectangle([
                mon.x,
                mon.y,
                mon.width,
                mon.height,
            ]);
            const ws = this.monitor_work_area(mon.index);

            updated.set(mon.index, {area, ws});
        }

        // Maps every previously-known monitor index onto the index it has
        // become. The display server renumbers monitors as they come and go,
        // so this is keyed on geometry rather than on index alone.
        const changes = new Map<MonitorID, MonitorID>();
        const claimed = new Set<MonitorID>();
        const new_indices = [...updated.keys()];
        const old_indices = [...old_displays.keys()];

        for (const old of old_indices) {
            const area = old_displays.get(old)?.area;

            if (!area) continue;

            const match = new_indices.find(
                index =>
                    !claimed.has(index) && updated.get(index)?.area.eq(area)
            );

            if (match === undefined) continue;

            changes.set(old, match);
            claimed.add(match);
        }

        if (!changes.has(old_primary)) {
            changes.set(old_primary, primary_display);
            claimed.add(primary_display);
        }

        // Any monitor we have no match for has been disconnected.
        for (const old of old_indices) {
            if (!changes.has(old)) changes.set(old, primary_display);
        }

        const forest = this.auto_tiler.forest;

        this.displays = [primary_display, updated];

        const target_monitor = (monitor: MonitorID): MonitorID =>
            changes.get(monitor) ?? primary_display;

        // Snapshot every toplevel tree along with the slot it currently holds.
        const trees: Array<[Fork, MonitorID, WorkspaceID]> = new Array();

        for (const f of forest.forks.values()) {
            if (f.is_toplevel) trees.push([f, f.monitor, f.workspace]);
        }

        // A tree whose monitor survived keeps its slot, and reserves it against
        // the trees arriving from a monitor that did not.
        const occupied = new Map<MonitorID, Set<WorkspaceID>>();
        const movers = new Map<
            MonitorID,
            Array<[Fork, MonitorID, WorkspaceID]>
        >();

        for (const tree of trees) {
            const [, monitor, workspace] = tree;
            const target = target_monitor(monitor);

            if (target === monitor) {
                if (!occupied.has(target)) occupied.set(target, new Set());
                occupied.get(target)?.add(workspace);
                continue;
            }

            if (!movers.has(target)) movers.set(target, new Array());
            movers.get(target)?.push(tree);
        }

        // Nothing is being re-homed. This covers resolution changes, panel
        // changes, and rearranging monitors that all survived -- none of which
        // need to disturb a tree's slot.
        if (movers.size === 0) {
            update_tiling();
            return;
        }

        if (this.displays_updating !== null) {
            GLib.source_remove(this.displays_updating);
            this.displays_updating = null;
        }

        if (this.workareas_update !== null) {
            GLib.source_remove(this.workareas_update);
            this.workareas_update = null;
        }

        // Delay actions in case of temporary connection loss
        this.displays_updating = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            2000,
            () => {
                (() => {
                    if (!this.auto_tiler) return;

                    const displays = this.displays[1];
                    const batch = new Array<Migration>();

                    for (const [monitor, group] of movers) {
                        const display = displays.get(monitor);

                        if (!display) continue;

                        // Keep each original monitor's trees contiguous, and
                        // each workspace's trees in the order they were laid
                        // out, so the arrangement survives the re-homing.
                        group.sort(
                            (a, b) =>
                                a[1] - b[1] ||
                                a[2] - b[2] ||
                                a[0].entity[0] - b[0].entity[0]
                        );

                        const taken =
                            occupied.get(monitor) ?? new Set<WorkspaceID>();

                        // `workspaces-only-on-primary` pins every non-primary
                        // monitor to workspace 0, so only one tree can
                        // legitimately live there.
                        const pinned = this.should_ignore_workspace(monitor);

                        let next = 0;

                        for (const [fork] of group) {
                            let target_ws: WorkspaceID;

                            if (pinned) {
                                if (taken.has(0)) {
                                    log.warn(
                                        `Mosaic: two trees want workspace 0 ` +
                                            `on monitor ${monitor}; skipping`
                                    );
                                    continue;
                                }

                                target_ws = 0;
                            } else {
                                while (taken.has(next)) next += 1;
                                target_ws = next;
                            }

                            taken.add(target_ws);

                            if (target_ws >= wom.get_n_workspaces()) {
                                wom.append_new_workspace(
                                    false,
                                    global.get_current_time()
                                );
                            }

                            batch.push([
                                fork,
                                monitor,
                                target_ws,
                                display.ws.clone(),
                            ]);
                        }
                    }

                    apply_migrations(batch);

                    return;
                })();

                this.displays_updating = null;
                return false;
            }
        );
    }

    update_scale() {
        const new_dpi = St.ThemeContext.get_for_stage(
            global.stage
        ).scale_factor;
        const diff = new_dpi / this.dpi;
        this.dpi = new_dpi;

        this.column_size *= diff;
        this.row_size *= diff;

        this.gap_inner_prev *= diff;
        this.gap_inner *= diff;
        this.gap_inner_half *= diff;
        this.gap_outer_prev *= diff;
        this.gap_outer *= diff;
        this.gap_outer_top *= diff;
        this.gap_outer_right *= diff;
        this.gap_outer_bottom *= diff;
        this.gap_outer_left *= diff;

        this.update_inner_gap();
        this.update_outer_gap();
    }

    update_snapped() {
        for (const entity of this.snapped.find(val => val)) {
            const window = this.windows.get(entity);
            if (window) this.tiler.snap(window);
        }
    }

    /// Auto-tiles a window immediately (used for plain new windows and drag
    /// ghosts once their grab has ended).
    tile_instant(win: Window.ShellWindow) {
        if (!win.actor_exists() || !this.auto_tiler || !win.is_tilable(this)) {
            return;
        }
        this.size_signals_block(win);
        this.auto_tiler.auto_tile(this, win, this.init);
        this.size_signals_unblock(win);
        this.schedule_idle(() => {
            this.windows.with(win.entity, window => {
                window.meta.raise();
                window.meta.unminimize();
                window.activate(this, false);
            });

            return false;
        });
    }

    /// Force-finishes every pending deferred tile (e.g. when a grab ends) and
    /// tiles those windows immediately.
    finish_deferred_tiles() {
        const tiled = [];

        for (const [entity, entry] of this.deferred_tiles) {
            GLib.source_remove(entry.id);
            tiled.push(this.windows.get(entity));
        }

        this.deferred_tiles.clear();

        for (const win of tiled) {
            if (win) this.tile_instant(win);
        }
    }

    /// Defers auto-tiling until a window moving with the pointer stops moving.
    schedule_deferred_tile(win: Window.ShellWindow) {
        if (this.deferred_tiles.has(win.entity)) return;

        const finish = () => this.tile_instant(win);

        const check = () => {
            const entry = this.deferred_tiles.get(win.entity);
            if (!entry) return GLib.SOURCE_REMOVE;

            if (
                !win.actor_exists() ||
                this.auto_tiler?.attached.get(win.entity)
            ) {
                this.deferred_tiles.delete(win.entity);
                return GLib.SOURCE_REMOVE;
            }

            const rect = win.rect();
            entry.ticks += 1;

            // A window that moves is a drag ghost tracking the pointer.
            if (!rect.eq(entry.last)) {
                entry.last = rect;
                entry.moved_once = true;
                entry.stable = 0;
            } else {
                entry.stable += 1;
            }

            // Deferred tiles only exist for windows created during a drag.
            // Drag ghosts tile once motionless for ~500ms (5 ticks at 100ms);
            // a window that never moved is a fallback and tiles after 1 tick.
            const settled =
                (!entry.moved_once && entry.ticks >= 1) ||
                (entry.moved_once && entry.stable >= 5) ||
                entry.ticks >= 100;

            if (!settled) return GLib.SOURCE_CONTINUE;

            this.deferred_tiles.delete(win.entity);
            finish();
            return GLib.SOURCE_REMOVE;
        };

        this.deferred_tiles.set(win.entity, {
            id: GLib.timeout_add(GLib.PRIORITY_LOW, 100, check),
            last: win.rect().clone(),
            stable: 0,
            ticks: 0,
            moved_once: false,
        });
    }

    /// Fetches the window entity which is associated with the metacity window metadata.
    window_entity(meta: Meta.Window | null): Entity | null {
        if (!meta) return null;

        if (is_desktop_window(meta)) return null;

        let id: number;

        try {
            id = meta.get_stable_sequence();
        } catch (e) {
            return null;
        }

        // Locate the window entity with the matching ID
        let entity = this.ids.find(comp => comp == id).next().value;

        // Validate that the ids entry still resolves to a live ShellWindow.
        // If it is orphaned (or the ids entry drifted, e.g. across a cached
        // restore on unlock), fall back to scanning windows by meta identity so
        // we never return a dead entity or duplicate an existing window/border.
        if (entity && !this.windows.get(entity)) {
            entity = null;
        }

        if (!entity) {
            for (const [ent, win] of this.windows.iter()) {
                if (win.meta === meta) {
                    entity = ent;
                    break;
                }
            }
        }

        // If not found, create a new entity with a ShellWindow component.
        if (!entity) {
            const actor = meta.get_compositor_private();
            if (!actor) return null;

            let window_app: any = null;
            let name: string;

            try {
                window_app =
                    Shell.WindowTracker.get_default().get_window_app(meta);
            } catch (e) {
                window_app = null;
            }

            name = (
                window_app?.get_name() ??
                Window.fallback_identity(meta) ??
                'unknown'
            ).replace(/&/g, '&amp;');

            // Only permit normal, dialog, and modal dialogs
            const window_type = (meta as any).get_window_type();
            if (window_type !== 0 && window_type !== 3 && window_type !== 4) {
                return null;
            }

            entity = this.create_entity();

            this.ids.insert(entity, id);
            this.names.insert(entity, name);

            let win = new Window.ShellWindow(entity, meta, window_app, this);

            this.windows.insert(entity, win);
            this.monitors.insert(entity, [
                win.meta.get_monitor(),
                win.workspace_id(),
            ]);

            const grab_focus = () => {
                this.schedule_idle(() => {
                    this.windows.with(entity, window => {
                        window.meta.raise();
                        window.meta.unminimize();
                        window.activate(this, false);
                    });

                    return false;
                });
            };

            if (
                this.auto_tiler &&
                !win.meta.minimized &&
                win.is_tilable(this)
            ) {
                let id = actor.connect('first-frame', () => {
                    if (this.grab_op !== null) {
                        this.schedule_deferred_tile(win);
                    } else {
                        this.tile_instant(win);
                    }
                    actor.disconnect(id);
                });
            } else {
                grab_focus();
            }
        }
        return entity;
    }

    /// Returns the tilable window(s) that the mouse pointer is currently hovering above.
    *windows_at_pointer(
        cursor: Rectangle,
        monitor: number,
        workspace: number
    ): IterableIterator<Window.ShellWindow> {
        for (const entity of this.monitors.find(
            m => m[0] == monitor && m[1] == workspace
        )) {
            let window = this.windows.with(entity, window => {
                return window.is_tilable(this) && window.rect().contains(cursor)
                    ? window
                    : null;
            });

            if (window) yield window;
        }
    }

    cursor_status(): [Rectangle, number] {
        const cursor = cursor_rect();
        const rect = new Mtk.Rectangle({
            x: cursor.x,
            y: cursor.y,
            width: 1,
            height: 1,
        });
        const monitor = display.get_monitor_index_for_rect(rect);
        return [cursor, monitor];
    }

    /** Fetch a workspace by its index */
    workspace_by_id(id: number): Meta.Workspace | null {
        return wom.get_workspace_by_index(id);
    }

    workspace_id(window: Window.ShellWindow | null = null): [number, number] {
        let id: [number, number] = window
            ? [window.meta.get_monitor(), window.workspace_id()]
            : [this.active_monitor(), this.active_workspace()];

        id[0] = Math.max(0, id[0]);
        id[1] = Math.max(0, id[1]);

        return id;
    }

    is_floating(window: Window.ShellWindow): boolean {
        let shall_float: boolean = false;
        let wm_class = window.identity(this);
        let wm_title = window.meta.get_title();

        if (wm_class && wm_title) {
            shall_float = this.conf.window_shall_float(wm_class, wm_title);
        }

        let floating_tagged = this.contains_tag(window.entity, Tags.Floating);
        let force_tiled_tagged = this.contains_tag(
            window.entity,
            Tags.ForceTile
        );
        // Tags.Tiled does not seem to matter, so not checking here

        return (
            (floating_tagged && !force_tiled_tagged) ||
            (shall_float && !force_tiled_tagged)
        );
    }
}

let ext: Ext | null = null;
let indicator: any = null;
let sysIndicator: any = null;
let enableSourceId = 0;

declare global {
    var MosaicExtension: any;
}

export default class MosaicExtension extends Extension {
    enable() {
        if (enableSourceId) {
            GLib.source_remove(enableSourceId);
            enableSourceId = 0;
        }
        enableSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            enableSourceId = 0;
            let restored = false;
            globalThis.MosaicExtension = this;
            const settings = globalThis.MosaicExtension.getSettings();
            log.info('enable');

            if (!ext) {
                try {
                    const data = JSON.parse(
                        settings.get_string(MOSAIC_CACHED_STATE)
                    );
                    ext = Ext.fromJSON(data);
                    restored = true;
                } catch (error) {
                    ext = null;
                    log.debug('COULD NOT READ CACHED STATE');
                    if (error instanceof Error) {
                        log.debug(error.message);
                    }
                }

                if (!restored) {
                    log.debug('CREATING NEW EXTENSION INSTANCE');
                    ext = new Ext();
                    ext.register_fn(() => {
                        if (ext?.auto_tiler) ext.snap_windows();
                    });
                }
            }

            settings.set_string(MOSAIC_CACHED_STATE, '');

            if (!ext) {
                log.error('EXT IS NULL - CONFIGURATION SKIPPED');
                return GLib.SOURCE_REMOVE;
            }

            log.debug('CONFIGURING EXTENSION');
            if (ext.settings.show_skiptaskbar()) {
                _show_skip_taskbar_windows(ext);
            } else {
                _hide_skip_taskbar_windows();
            }

            ext.injections_add();
            ext.signals_attach();

            if (!ext.overlay.get_parent()) {
                layoutManager.addChrome(ext.overlay);
            }

            if (!indicator) {
                indicator = new PanelSettings.MosaicIndicator(ext);
            }
            ext.toggle_indicator();

            ext.keybindings
                .enable(ext, ext.keybindings.global)
                .enable(ext, ext.keybindings.window_focus);

            if (ext.settings.tile_by_default()) {
                ext.auto_tile_on(restored);
            }
            if (sysIndicator) sysIndicator.update();
            return GLib.SOURCE_REMOVE;
        });
    }
    disable() {
        log.info('disable');

        if (enableSourceId) {
            GLib.source_remove(enableSourceId);
            enableSourceId = 0;
            return;
        }

        const settings = this.getSettings();
        settings.set_string(MOSAIC_CACHED_STATE, '');

        if (ext) {
            if (sessionMode.isLocked) {
                try {
                    const cachedState = JSON.stringify(ext);
                    settings.set_string(MOSAIC_CACHED_STATE, cachedState);
                    log.debug('CACHE SUCCESFULLY STORED');
                } catch {
                    log.debug('CACHE UNSUCCESSFULLY STORED');
                }
            }
            delete globalThis.MosaicExtension;
            ext.destroy_all_borders();

            if (ext.settings.tile_by_default())
                ext.settings.set_edge_tiling(true);
            ext.injections_remove();
            ext.timeouts_remove();
            ext.signals_remove();
            ext.stop();
            ext.tiler.destroy();
            ext.overlay.visible = false;
            disable_window_attention_handler();

            if (ext.overlay.get_parent()) {
                layoutManager.removeChrome(ext.overlay);
            }
            ext.overlay.destroy();

            ext.dbus.destroy();

            ext.keybindings
                .disable(ext.keybindings.global)
                .disable(ext.keybindings.window_focus);

            if (ext.auto_tiler) {
                ext.auto_tiler.destroy(ext);
                ext.auto_tiler = null;
            }

            if (ext.exceptions_ipc) {
                ext.exceptions_ipc.cancellable.cancel();
                ext.exceptions_ipc.child.force_exit();
                ext.exceptions_ipc = null;
            }

            _hide_skip_taskbar_windows();
            ext = null;
        }

        if (indicator) {
            indicator.destroy();
            indicator = null;
        }

        enable_window_attention_handler();
    }
}

const handler = windowAttentionHandler;

function enable_window_attention_handler() {
    if (handler && !handler._windowDemandsAttentionId) {
        handler._windowDemandsAttentionId = global.display.connect(
            'window-demands-attention',
            (display, window) => {
                handler._onWindowDemandsAttention(display, window);
            }
        );
    }
}

function disable_window_attention_handler() {
    if (handler && handler._windowDemandsAttentionId) {
        global.display.disconnect(handler._windowDemandsAttentionId);
        handler._windowDemandsAttentionId = null;
    }
}

function* iter_workspaces(manager: any): IterableIterator<[number, any]> {
    let idx = 0;
    let ws = manager.get_workspace_by_index(idx);
    while (ws !== null) {
        yield [idx, ws];
        idx += 1;
        ws = manager.get_workspace_by_index(idx);
    }
}

let default_isoverviewwindow_ws: any;
let default_isoverviewwindow_ws_thumbnail: any;
let default_init_appswitcher: any;
let default_getwindowlist_windowswitcher: any;

/**
 * Decorates the default gnome-shell workspace/overview handling
 * of skip_task_bar. And have those window types included in gnome-mosaic.
 * Should only be called on extension#enable()
 *
 * NOTE to future maintainer:
 * Skip taskbar has been left out by upstream for a reason. And the
 * Shell.WindowTracker seems to skip handling skip taskbar windows, so they are
 * null or undefined. GNOME 40+ and lower version checking should be done to
 * constantly support having them within gnome-mosaic.
 *
 * Known skip taskbars ddterm, conky, guake, minimized to tray apps, etc.
 *
 * While minimize to tray are the target for this feature,
 * skip taskbars that float/and avail workspace all
 * need to added to config.ts as default floating
 *
 */
function _show_skip_taskbar_windows(ext: Ext) {
    // Handle the overview
    if (!default_isoverviewwindow_ws) {
        default_isoverviewwindow_ws = Workspace.prototype._isOverviewWindow;
        Workspace.prototype._isOverviewWindow = function (win: any) {
            let meta_win = win;
            return (
                is_valid_minimize_to_tray(meta_win, ext) ||
                default_isoverviewwindow_ws(win)
            );
        };
    }

    // Handle the workspace thumbnail
    if (!default_isoverviewwindow_ws_thumbnail) {
        default_isoverviewwindow_ws_thumbnail =
            WorkspaceThumbnail.prototype._isOverviewWindow;
        WorkspaceThumbnail.prototype._isOverviewWindow = function (win: any) {
            let meta_win = win.get_meta_window();
            return (
                is_valid_minimize_to_tray(meta_win, ext) ||
                default_isoverviewwindow_ws_thumbnail(win)
            );
        };
    }

    // Handle switch-windows
    if (!default_getwindowlist_windowswitcher) {
        default_getwindowlist_windowswitcher =
            WindowSwitcherPopup.prototype._getWindowList;
        WindowSwitcherPopup.prototype._getWindowList = function () {
            let workspace = null;

            if (this._settings.get_boolean('current-workspace-only')) {
                let workspaceManager = global.workspace_manager;
                workspace = workspaceManager.get_active_workspace();
            }

            let windows = global.display.get_tab_list(
                Meta.TabList.NORMAL_ALL,
                workspace
            );
            return windows
                .map(w => {
                    let meta_win = w.is_attached_dialog()
                        ? w.get_transient_for()
                        : w;
                    if (meta_win) {
                        if (
                            !meta_win.skip_taskbar ||
                            is_valid_minimize_to_tray(meta_win, ext)
                        ) {
                            return meta_win;
                        }
                    }
                    return null;
                })
                .filter((w, i, a) => w != null && a.indexOf(w) == i);
        };
    }
}

/**
 * This is the cleanup/restore of the decorator for skip_taskbar when gnome-mosaic
 * is disabled.
 * Should only be called on extension#disable()
 *
 * Default functions should be checked if they exist,
 * especially when skip taskbar setting was left on during an update
 *
 */
function _hide_skip_taskbar_windows() {
    if (default_isoverviewwindow_ws) {
        Workspace.prototype._isOverviewWindow = default_isoverviewwindow_ws;
        default_isoverviewwindow_ws = null;
    }

    if (default_isoverviewwindow_ws_thumbnail) {
        WorkspaceThumbnail.prototype._isOverviewWindow =
            default_isoverviewwindow_ws_thumbnail;
        default_isoverviewwindow_ws_thumbnail = null;
    }

    if (default_init_appswitcher) {
        // AppSwitcher.prototype._init = default_init_appswitcher;
        default_init_appswitcher = null;
    }

    if (default_getwindowlist_windowswitcher) {
        WindowSwitcherPopup.prototype._getWindowList =
            default_getwindowlist_windowswitcher;
        default_getwindowlist_windowswitcher = null;
    }
}

/**
 * Moved skip task bar checking on this function/method
 * Synchronized with ShellTracker type checks and watch out for attached dialogs
 *
 * Thanks to Bananaman and upstream gnome-shell devs for the information
 *
 * https://github.com/pop-os/shell/issues/1251
 */
function is_valid_minimize_to_tray(meta_win: Meta.Window, ext: Ext) {
    let cfg = ext.conf;
    let valid_min_to_tray = false;
    switch (meta_win.window_type) {
        case Meta.WindowType.NORMAL:
        case Meta.WindowType.UTILITY: // Gimp (Non-Single Window Mode)
            // Don't track OR (override redirect)-windows since those are never
            // allowed to be window managed:
            valid_min_to_tray = !meta_win.is_override_redirect();
            break;
    }

    let gnome_shell_wm_class =
        meta_win.get_wm_class() === 'Gjs' ||
        meta_win.get_wm_class() === 'Gnome-shell';
    let show_skiptb = !cfg.skiptaskbar_shall_hide(meta_win);

    valid_min_to_tray =
        valid_min_to_tray &&
        !meta_win.is_attached_dialog() &&
        show_skiptb &&
        meta_win.skip_taskbar &&
        meta_win.get_wm_class() !== null &&
        !gnome_shell_wm_class;

    return valid_min_to_tray;
}
