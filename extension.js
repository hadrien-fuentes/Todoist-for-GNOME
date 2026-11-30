import GObject from 'gi://GObject';
import St from 'gi://St';
import Soup from 'gi://Soup';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

const API_URL = 'https://api.todoist.com/api/v1/tasks';
const PROJECTS_URL = 'https://api.todoist.com/api/v1/projects';
const INBOX_OPTION = {id: null, name: 'Inbox'};
const ALL_PROJECTS_OPTION = {id: null, name: 'All'};
const PROJECT_SHORTCUTS = '1234567890';

// Web fallback used to open a specific task (works even when the desktop
// app has no todoist:// URI handler registered). The task's numeric/string
// id alone is enough — Todoist's web app only reads the last path segment,
// the human-readable slug before it is optional and purely cosmetic.
const TODOIST_WEB_TASK_URL = id => `https://app.todoist.com/app/task/${id}`;

// The menu is noticeably wider than the default so it looks nicer and the
// text has to be truncated less often. The title wraps up to TITLE_MAX_LINES
// lines, and if that's still not enough, we truncate and add "…" at the end.
const TITLE_WRAP_WIDTH = 240;
const TITLE_MAX_LINES = 3;

// Timings for the "task completed" animation: a short green flash on the
// button, then the row slides away to the left and fades out, then the
// now-empty space collapses. The "task added" animation (see
// _animateTaskAdded) plays the slide/fade/collapse steps in reverse.
const COMPLETE_FLASH_MS = 180;
const COMPLETE_SLIDE_MS = 220;
const COMPLETE_COLLAPSE_MS = 160;
const COMPLETE_SLIDE_DISTANCE = 48;

// Muted opacity (0-255, Clutter scale) for the task metadata line (date,
// deadline), kept visibly dimmer than the task title.
const META_OPACITY = 150;

// St.BoxLayout gained orientation in GNOME 48 and lost vertical in GNOME 51.
const VERTICAL_BOX_LAYOUT = St.BoxLayout.find_property('orientation')
    ? {orientation: Clutter.Orientation.VERTICAL}
    : {vertical: true};

function createScrollView(child, styleClass) {
    const view = new St.ScrollView({
        style_class: styleClass,
        hscrollbar_policy: St.PolicyType.NEVER,
        vscrollbar_policy: St.PolicyType.AUTOMATIC,
        clip_to_allocation: true,
        reactive: true,
    });
    // In GNOME 45, St.ScrollView still uses the container interface.
    if (view instanceof St.Bin)
        view.add_actor(child);
    else
        view.set_child(child);
    return view;
}

function scrollToItem(view, item) {
    const adjustment = view.get_vadjustment?.() ?? view.vscroll.adjustment;
    adjustment.clamp_page(item.y, item.y + Math.min(item.height, adjustment.page_size));
}

const ProjectPicker = GObject.registerClass(
class ProjectPicker extends St.BoxLayout {
    _init(defaultOption, {shortcuts = false, onSelect = null} = {}) {
        super._init({...VERTICAL_BOX_LAYOUT, style_class: 'todoist-project-picker', x_expand: true});
        this._defaultOption = defaultOption;
        this._shortcuts = shortcuts;
        this._onSelect = onSelect;
        this._choices = [];
        this.projectId = null;

        this._row = new St.BoxLayout({style_class: 'todoist-project-row', x_expand: true});
        this.add_child(this._row);
        this._more = new St.Button({
            style_class: 'todoist-project-button',
            label: '…',
            accessible_name: 'More projects',
            can_focus: true,
            visible: false,
        });
        this._more.connect('clicked', () => {
            this._overflow.visible = !this._overflow.visible;
            this._more.checked = this._overflow.visible;
            if (this._overflow.visible)
                this._choices.find(choice => choice.overflowButton.visible)?.overflowButton.grab_key_focus();
        });
        this._row.add_child(this._more);

        this._overflowList = new St.BoxLayout(VERTICAL_BOX_LAYOUT);
        this._overflow = createScrollView(this._overflowList, 'todoist-project-overflow');
        this._overflow.hide();
        this.add_child(this._overflow);

        this._layoutSource = 0;
        this._row.connect('notify::width', () => this._queueFit());
        this.connect('notify::mapped', () => this._queueFit());
        this.connect('style-changed', () => this._queueFit());
        this.connect('key-press-event', (_actor, event) => this.handleKey(event));
        this.connect('destroy', () => {
            if (this._layoutSource)
                GLib.Source.remove(this._layoutSource);
        });

        this.setOptions([]);
    }

    vfunc_get_preferred_width(_forHeight) {
        // The surrounding menu or dialog sets the width available to the buttons.
        return [0, 0];
    }

    setOptions(projects) {
        const options = [this._defaultOption, ...projects];
        if (options.length === this._choices.length && options.every((option, index) =>
            option.id === this._choices[index].id && option.name === this._choices[index].name))
            return;

        this.close();
        for (const {button, overflowButton} of this._choices) {
            button.destroy();
            overflowButton.destroy();
        }
        if (!options.some(option => option.id === this.projectId))
            this.projectId = null;

        this._choices = options.map(({id, name}, index) => {
            const shortcut = this._shortcuts ? PROJECT_SHORTCUTS[index] : null;
            const button = this._makeButton(id, name, shortcut, 'todoist-project-chip');
            const overflowButton = this._makeButton(id, name, shortcut, 'todoist-project-overflow-button');
            button.visible = index === 0;
            this._row.insert_child_below(button, this._more);
            this._overflowList.add_child(overflowButton);
            overflowButton.connect('key-focus-in', () => scrollToItem(this._overflow, overflowButton));
            return {id, name, button, overflowButton};
        });
        this._updateSelection();
        this._queueFit();
    }

    _makeButton(id, name, shortcut, styleClass) {
        const button = new St.Button({
            style_class: `todoist-project-button ${styleClass}`,
            label: shortcut ? `⇧${shortcut}  ${name}` : name,
            accessible_name: shortcut ? `${name} (Shift+${shortcut})` : name,
            can_focus: true,
        });
        button.connect('clicked', () => this._select(id));
        return button;
    }

    _queueFit() {
        if (this._layoutSource || !this.mapped)
            return;
        this._layoutSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._layoutSource = 0;
            if (this.mapped)
                this._fitButtons();
            return GLib.SOURCE_REMOVE;
        });
    }

    _fitButtons() {
        if (!this._row.has_allocation())
            return;

        const spacing = this._row.get_theme_node().get_length('spacing');
        const widths = this._choices.map(({button}) => button.get_preferred_width(-1)[1] + spacing);
        const available = this._row.width + spacing;
        const fits = widths.reduce((total, width) => total + width, 0) <= available;
        const selected = this._choices.findIndex(choice => choice.id === this.projectId);
        const visible = new Set([0, selected]);
        let remaining = available - this._more.get_preferred_width(-1)[1] - spacing;
        for (const index of visible)
            remaining -= widths[index];

        for (const [index, choice] of this._choices.entries()) {
            if (!visible.has(index) && widths[index] <= remaining) {
                visible.add(index);
                remaining -= widths[index];
            }
            choice.button.visible = fits || visible.has(index);
            choice.overflowButton.visible = !choice.button.visible;
        }
        if (fits)
            this.close();
        this._more.visible = !fits;
    }

    _select(id) {
        const focus = this.get_stage()?.get_key_focus();
        const fromOverflow = focus && this._overflow.contains(focus);
        this.close();
        if (this.projectId !== id) {
            this.projectId = id;
            this._updateSelection();
            this._fitButtons();
            this._onSelect?.();
        }
        if (fromOverflow)
            this._choices.find(choice => choice.id === id)?.button.grab_key_focus();
    }

    _updateSelection() {
        for (const {id, button, overflowButton} of this._choices) {
            button.checked = id === this.projectId;
            overflowButton.checked = button.checked;
        }
    }

    handleKey(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Escape && this._overflow.visible) {
            this.close();
            this._more.grab_key_focus();
            return Clutter.EVENT_STOP;
        }

        if (!this._shortcuts)
            return Clutter.EVENT_PROPAGATE;
        const modifiers = event.get_state();
        const {SHIFT_MASK, CONTROL_MASK, MOD1_MASK, SUPER_MASK, META_MASK} = Clutter.ModifierType;
        if (!(modifiers & SHIFT_MASK) || (modifiers & (CONTROL_MASK | MOD1_MASK | SUPER_MASK | META_MASK)))
            return Clutter.EVENT_PROPAGATE;

        // XKB keycodes 10–19 are the top number row, even when Shift produces punctuation.
        const keycode = event.get_key_code();
        let index = keycode - 10;
        if (symbol >= Clutter.KEY_KP_0 && symbol <= Clutter.KEY_KP_9)
            index = PROJECT_SHORTCUTS.indexOf(String(symbol - Clutter.KEY_KP_0));
        const choice = index >= 0 && index < PROJECT_SHORTCUTS.length ? this._choices[index] : null;
        if (!choice)
            return Clutter.EVENT_PROPAGATE;

        this._select(choice.id);
        return Clutter.EVENT_STOP;
    }

    close() {
        this._overflow.hide();
        this._more.checked = false;
    }
});

const pad2 = n => String(n).padStart(2, '0');

// Parses inline task metadata the same way it's typed in Todoist's own
// quick-add bar:
//   - "!!1".."!!4" sets the priority, using Todoist's own UI numbering
//     (1 = most urgent/red, 4 = default/no priority).
//   - "mm.dd.yyyy" sets the due date.
//   - "hh:mm" (24h) sets the due time; combined with a date if one is also
//     present, otherwise assumed to be today.
// Matched tokens are stripped out of the returned content.
function parseTaskInput(rawText) {
    let text = ` ${rawText.trim()} `;

    let priority = null;
    text = text.replace(/(\s)!!([1-4])(?=\s)/, (m, pre, uiLevel) => {
        priority = 5 - Number(uiLevel); // "!!1" (most urgent) -> API priority 4
        return pre;
    });

    let year = null, month = null, day = null;
    text = text.replace(/(\s)(\d{1,2})\.(\d{1,2})\.(\d{4})(?=\s)/, (m, pre, mm, dd, yyyy) => {
        const mi = Number(mm), di = Number(dd);
        if (mi >= 1 && mi <= 12 && di >= 1 && di <= 31) {
            month = mi;
            day = di;
            year = Number(yyyy);
            return pre;
        }
        return m; // doesn't look like a real date - leave it in the text
    });

    let hour = null, minute = null;
    text = text.replace(/(\s)([01]?\d|2[0-3]):([0-5]\d)(?=\s)/, (m, pre, hh, mi) => {
        hour = Number(hh);
        minute = Number(mi);
        return pre;
    });

    let dueDate = null;
    let dueDatetime = null;

    if (year !== null) {
        dueDate = `${year}-${pad2(month)}-${pad2(day)}`;
        if (hour !== null)
            dueDatetime = `${dueDate}T${pad2(hour)}:${pad2(minute)}:00`;
    } else if (hour !== null) {
        const today = new Date();
        dueDate = `${today.getFullYear()}-${pad2(today.getMonth() + 1)}-${pad2(today.getDate())}`;
        dueDatetime = `${dueDate}T${pad2(hour)}:${pad2(minute)}:00`;
    }

    return {
        content: text.trim().replace(/\s+/g, ' '),
        priority,
        dueDate: dueDatetime ? null : dueDate,
        dueDatetime,
    };
}

const isSameDay = (a, b) =>
    a && b &&
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();

// Text shown on the "Date" pill once a date is picked: "Today" / "Tomorrow"
// for those two, otherwise a short locale-aware date (year only if it's not
// the current one).
function formatPickedDate(date) {
    const today = new Date();
    if (isSameDay(date, today))
        return 'Today';
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    if (isSameDay(date, tomorrow))
        return 'Tomorrow';
    const opts = {day: 'numeric', month: 'short'};
    if (date.getFullYear() !== today.getFullYear())
        opts.year = 'numeric';
    return new Intl.DateTimeFormat(undefined, opts).format(date);
}

// Small month-grid calendar shown as a popup right under the "Date" pill
// (a regular Shell PopupMenu, so it floats above the dialog, closes on
// outside click / Escape, and is positioned by the Shell itself).
//
// `onPick(date | null)` is called when a day is clicked, or "Clear" is
// pressed (null). The popup closes itself after a pick.
class DatePickerPopup {
    constructor(sourceButton, onPick) {
        this._onPick = onPick;
        this._signalConnections = [];
        this._gridConnections = [];
        this._selected = null;

        const now = new Date();
        this._viewYear = now.getFullYear();
        this._viewMonth = now.getMonth();

        this.menu = new PopupMenu.PopupMenu(sourceButton, 0.5, St.Side.TOP);
        this.menu.actor.add_style_class_name('todoist-calendar-menu');
        Main.uiGroup.add_child(this.menu.actor);
        this.menu.actor.hide();

        // The manager takes care of the modal grab (click outside / Esc
        // closes the popup) while the dialog itself stays open.
        this._manager = new PopupMenu.PopupMenuManager(sourceButton);
        this._manager.addMenu(this.menu);

        this._connect(this.menu, 'open-state-changed', (_menu, open) => {
            if (!open)
                return;
            // Always open on the month of the picked date (or today's).
            const base = this._selected ?? new Date();
            this._viewYear = base.getFullYear();
            this._viewMonth = base.getMonth();
            this._rebuildGrid();
        });

        const root = new St.BoxLayout({...VERTICAL_BOX_LAYOUT, style_class: 'todoist-calendar'});

        // --- Month navigation ---
        const nav = new St.BoxLayout({style_class: 'todoist-calendar-nav'});
        nav.add_child(this._makeNavButton('go-previous-symbolic', () => this._shiftMonth(-1)));
        this._monthLabel = new St.Label({
            style_class: 'todoist-calendar-month',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        nav.add_child(this._monthLabel);
        nav.add_child(this._makeNavButton('go-next-symbolic', () => this._shiftMonth(1)));
        root.add_child(nav);

        // --- Weekday header + day grid (Monday first) ---
        this._layout = new Clutter.GridLayout({
            column_homogeneous: true,
            row_homogeneous: true,
        });
        this._grid = new St.Widget({
            style_class: 'todoist-calendar-grid',
            layout_manager: this._layout,
            x_expand: true,
        });
        root.add_child(this._grid);

        // --- Footer: Clear / Today ---
        const footer = new St.BoxLayout({style_class: 'todoist-calendar-footer'});
        const clearButton = new St.Button({
            label: 'Clear',
            style_class: 'todoist-calendar-footer-button',
            can_focus: true,
            track_hover: true,
        });
        this._connect(clearButton, 'clicked', () => this._pick(null));
        footer.add_child(clearButton);
        footer.add_child(new St.Widget({x_expand: true}));
        const todayButton = new St.Button({
            label: 'Today',
            style_class: 'todoist-calendar-footer-button',
            can_focus: true,
            track_hover: true,
        });
        this._connect(todayButton, 'clicked', () => this._pick(new Date()));
        footer.add_child(todayButton);
        root.add_child(footer);

        this.menu.box.add_child(root);
        this._rebuildGrid();
    }

    _makeNavButton(iconName, callback) {
        const button = new St.Button({
            style_class: 'todoist-calendar-nav-button',
            can_focus: true,
            track_hover: true,
            child: new St.Icon({icon_name: iconName, icon_size: 16}),
        });
        this._connect(button, 'clicked', callback);
        return button;
    }

    _connect(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._signalConnections.push([object, id]);
        return id;
    }

    _connectGrid(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._gridConnections.push([object, id]);
        return id;
    }

    _shiftMonth(delta) {
        const d = new Date(this._viewYear, this._viewMonth + delta, 1);
        this._viewYear = d.getFullYear();
        this._viewMonth = d.getMonth();
        this._rebuildGrid();
    }

    _rebuildGrid() {
        for (const [object, id] of this._gridConnections)
            object.disconnect(id);
        this._gridConnections = [];
        this._grid.destroy_all_children();

        this._monthLabel.text = new Intl.DateTimeFormat(undefined, {
            month: 'long',
            year: 'numeric',
        }).format(new Date(this._viewYear, this._viewMonth, 1));

        // Weekday names, Monday first (2024-01-01 was a Monday).
        const weekdayFormat = new Intl.DateTimeFormat(undefined, {weekday: 'short'});
        for (let i = 0; i < 7; i++) {
            this._layout.attach(new St.Label({
                text: weekdayFormat.format(new Date(2024, 0, 1 + i)),
                style_class: 'todoist-calendar-weekday',
                x_align: Clutter.ActorAlign.CENTER,
            }), i, 0, 1, 1);
        }

        // 6 weeks always, so the popup doesn't change height between months.
        const first = new Date(this._viewYear, this._viewMonth, 1);
        const offset = (first.getDay() + 6) % 7;
        const today = new Date();

        for (let i = 0; i < 42; i++) {
            const date = new Date(this._viewYear, this._viewMonth, 1 - offset + i);

            const classes = ['todoist-calendar-day'];
            if (date.getMonth() !== this._viewMonth)
                classes.push('todoist-calendar-day-other');
            if (isSameDay(date, today))
                classes.push('todoist-calendar-day-today');
            if (isSameDay(date, this._selected))
                classes.push('todoist-calendar-day-selected');

            const button = new St.Button({
                label: String(date.getDate()),
                style_class: classes.join(' '),
                can_focus: true,
                track_hover: true,
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
            });
            this._connectGrid(button, 'clicked', () => this._pick(date));
            this._layout.attach(button, i % 7, 1 + Math.floor(i / 7), 1, 1);
        }
    }

    _pick(date) {
        this._selected = date;
        if (this.menu.isOpen)
            this.menu.toggle();
        this._onPick(date);
    }

    setSelected(date) {
        this._selected = date;
    }

    toggle() {
        this.menu.toggle();
    }

    destroy() {
        for (const [object, id] of this._gridConnections)
            object.disconnect(id);
        this._gridConnections = [];
        for (const [object, id] of this._signalConnections)
            object.disconnect(id);
        this._signalConnections = [];
        this._manager.removeMenu(this.menu);
        this.menu.destroy();
        this._manager = null;
        this.menu = null;
        this._onPick = null;
        this._grid = null;
        this._layout = null;
        this._monthLabel = null;
    }
}

// Small "Add task" popup, opened via the global keyboard shortcut. It's a
// lightweight modal dialog drawn by the Shell itself (like the built-in
// "Log Out" confirmation), not a separate OS window.
//
// `onSubmit(content, explicit, done)` is called on submit, where `explicit`
// carries whatever project/priority/date/time was picked with the pill buttons
// below the entry (each field is null if not picked - in that case
// whatever's typed inline in the content, e.g. "!!2", still applies).
const AddTaskDialog = GObject.registerClass(
class AddTaskDialog extends ModalDialog.ModalDialog {
    _init(onSubmit, extensionPath, projects) {
        super._init({styleClass: 'todoist-add-task-dialog', destroyOnClose: true});
        this._signalConnections = [];

        // Keep the Shell's normal modal fade, while giving the dialog itself
        // a subtle spring-like settle as it appears.
        this.dialogLayout.set_pivot_point(0.5, 0.5);
        this.dialogLayout.translation_y = -130;
        this._connectOwned(this, 'button-press-event', (_actor, event) => {
            if (event.get_button() !== 1)
                return Clutter.EVENT_PROPAGATE;

            const [x, y] = event.get_coords();
            const [dialogX, dialogY] = this.dialogLayout.get_transformed_position();
            const [dialogWidth, dialogHeight] = this.dialogLayout.get_transformed_size();
            if (x < dialogX || x > dialogX + dialogWidth ||
                y < dialogY || y > dialogY + dialogHeight) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._onSubmit = onSubmit;
        this._priorityLevel = 0; // 0 = none, 1..4 = P1..P4
        this._selectedDate = null; // null = none, else the Date picked in the calendar popup
        this._attachment = null;

        const content = new St.BoxLayout({...VERTICAL_BOX_LAYOUT, style_class: 'todoist-add-task-content'});

        const brandRow = new St.BoxLayout({
            style_class: 'todoist-add-task-brand-row',
            x_expand: true,
        });
        brandRow.add_child(new St.Widget({x_expand: true}));
        brandRow.add_child(new St.Icon({
            gicon: Gio.icon_new_for_string(
                GLib.build_filenamev([extensionPath, 'images', 'logo.svg'])),
            icon_size: 18,
            style_class: 'todoist-add-task-brand-logo',
        }));
        content.add_child(brandRow);

        // --- Task entry ---
        this._entry = new St.Entry({
            style_class: 'todoist-add-task-entry',
            hint_text: 'Task name',
            can_focus: true,
        });
        this._entry.clutter_text.set_single_line_mode(false);
        this._entry.clutter_text.set_line_wrap(true);
        this._entry.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        // Single-line mode also sets activatable. Re-enable it after allowing wrapping.
        this._entry.clutter_text.set_activatable(true);
        this._connectOwned(this._entry.clutter_text, 'activate', () => this._submit());
        this._connectOwned(this._entry.clutter_text, 'key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._connectOwned(this._entry, 'button-press-event', () => {
            this._entry.grab_key_focus();
            return Clutter.EVENT_PROPAGATE;
        });

        // No scrolling: the entry just wraps as it grows, and the dialog
        // (a plain vertical layout) grows taller right along with it.
        content.add_child(this._entry);

        this._projectPicker = new ProjectPicker(INBOX_OPTION, {shortcuts: true});
        this.setProjects(projects);
        content.add_child(this._projectPicker);
        this._connectOwned(this, 'captured-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.KEY_PRESS)
                return this._projectPicker.handleKey(event);
            return Clutter.EVENT_PROPAGATE;
        });

        // --- Options row: priority / date / time pickers, plus the submit
        // button on the right. ---
        const optionsRow = new St.BoxLayout({
            style_class: 'todoist-add-task-options-row',
            x_expand: true,
        });

        this._attachmentButton = this._makeOptionButton('mail-attachment-symbolic', 'Attach');
        this._attachmentButton.add_style_class_name('todoist-add-task-attachment-button');
        this._connectOwned(this._attachmentButton, 'clicked', () => this._chooseAttachment());
        optionsRow.add_child(this._attachmentButton);

        this._priorityButton = this._makeOptionButton('starred-symbolic', 'Priority');
        this._connectOwned(this._priorityButton, 'clicked', () => this._cyclePriority());
        optionsRow.add_child(this._priorityButton);

        this._dateButton = this._makeOptionButton('x-office-calendar-symbolic', 'Date');
        this._datePicker = new DatePickerPopup(this._dateButton, date => this._setDate(date));
        this._connectOwned(this._dateButton, 'clicked', () => this._datePicker.toggle());
        optionsRow.add_child(this._dateButton);

        this._timeEntry = new St.Entry({
            style_class: 'todoist-add-task-time-entry',
            hint_text: 'hh:mm',
            can_focus: true,
        });
        this._timeEntry.clutter_text.set_max_length(5);
        this._timeEntry.clutter_text.set_activatable(true);
        this._connectOwned(this._timeEntry.clutter_text, 'activate', () => this._submit());
        this._connectOwned(this._timeEntry, 'button-press-event', () => {
            this._timeEntry.grab_key_focus();
            return Clutter.EVENT_PROPAGATE;
        });
        const timeControl = new St.BoxLayout({
            style_class: 'todoist-add-task-time-control',
            y_align: Clutter.ActorAlign.CENTER,
        });
        timeControl.add_child(new St.Icon({
            icon_name: 'preferences-system-time-symbolic',
            icon_size: 14,
            style_class: 'todoist-add-task-option-icon',
        }));
        timeControl.add_child(this._timeEntry);
        optionsRow.add_child(timeControl);

        optionsRow.add_child(new St.Widget({x_expand: true}));

        this._addButton = new St.Button({
            style_class: 'todoist-add-task-submit',
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._addButton.child = new St.Icon({icon_name: 'go-up-symbolic', icon_size: 16});
        this._connectOwned(this._addButton, 'clicked', () => this._submit());
        optionsRow.add_child(this._addButton);

        content.add_child(optionsRow);
        this.contentLayout.add_child(content);

        this.setInitialKeyFocus(this._entry);
    }

    setProjects(projects) {
        this._projectPicker.setOptions(projects);
    }

    _connectOwned(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._signalConnections.push([object, id]);
        return id;
    }

    destroy() {
        for (const [object, id] of this._signalConnections)
            object.disconnect(id);
        this._signalConnections = [];
        this._datePicker?.destroy();
        this._datePicker = null;
        for (const name of ['_entry', '_timeEntry', '_addButton', '_attachmentButton',
            '_priorityButton', '_dateButton']) {
            this[name]?.destroy();
            this[name] = null;
        }
        this._attachment = null;
        this._onSubmit = null;
        super.destroy();
    }

    _makeOptionButton(iconName, defaultLabel) {
        const button = new St.Button({
            style_class: 'todoist-add-task-option-button',
            can_focus: true,
            track_hover: true,
        });
        const box = new St.BoxLayout({
            style_class: 'todoist-add-task-option-button-content',
        });
        box.add_child(new St.Icon({
            icon_name: iconName,
            icon_size: 14,
            style_class: 'todoist-add-task-option-icon',
        }));
        const label = new St.Label({
            text: defaultLabel,
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(label);
        button.child = box;
        button._label = label;
        button._defaultLabel = defaultLabel;
        return button;
    }

    _chooseAttachment() {
        // The Shell's modal grab keeps this dialog above the portal window.
        // Temporarily release the grab and hide the dialog so the system
        // file chooser can receive focus, then restore both on response.
        this.popModal();
        this.hide();

        const token = `todoist_${GLib.uuid_string_random().replaceAll('-', '')}`;
        let requestPath = null;
        let earlyResponse = null;
        const subscription = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.portal.Desktop',
            'org.freedesktop.portal.Request',
            'Response',
            null,
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _sender, objectPath, _interface, _signal, parameters) => {
                if (objectPath !== requestPath) {
                    earlyResponse = {objectPath, parameters};
                    return;
                }
                this._finishAttachmentChooser(parameters);
                Gio.DBus.session.signal_unsubscribe(subscription);
            }
        );

        Gio.DBus.session.call(
            'org.freedesktop.portal.Desktop',
            '/org/freedesktop/portal/desktop',
            'org.freedesktop.portal.FileChooser',
            'OpenFile',
            new GLib.Variant('(ssa{sv})', [
                '',
                'Attach a document',
                {
                    handle_token: new GLib.Variant('s', token),
                    modal: new GLib.Variant('b', true),
                },
            ]),
            new GLib.VariantType('(o)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (connection, result) => {
                try {
                    [requestPath] = connection.call_finish(result).deep_unpack();
                    if (earlyResponse?.objectPath === requestPath) {
                        this._finishAttachmentChooser(earlyResponse.parameters);
                        Gio.DBus.session.signal_unsubscribe(subscription);
                    }
                } catch (e) {
                    Gio.DBus.session.signal_unsubscribe(subscription);
                    this._restoreAfterAttachmentChooser();
                    Main.notify('Todoist for GNOME', `Could not open the file picker: ${e.message}`);
                }
            }
        );
    }

    _finishAttachmentChooser(parameters) {
        if (!this._entry)
            return;
        this._handleAttachmentChooserResponse(parameters);
        this._restoreAfterAttachmentChooser();
    }

    _restoreAfterAttachmentChooser() {
        if (!this._entry)
            return;
        this.show();
        this.pushModal();
    }

    _handleAttachmentChooserResponse(parameters) {
        const [response, results] = parameters.deep_unpack();
        if (response !== 0)
            return;

        const uris = results.uris?.deep_unpack?.() ?? results.uris;
        const uri = uris?.[0];
        if (!uri)
            return;
        this._attachment = Gio.File.new_for_uri(uri);
        this._setOptionLabel(this._attachmentButton, this._attachment.get_basename());
    }

    _setOptionLabel(button, text) {
        button._label.text = text || button._defaultLabel;
    }

    _cyclePriority() {
        this._priorityLevel = (this._priorityLevel + 1) % 5;

        for (let i = 1; i <= 4; i++)
            this._priorityButton.remove_style_class_name(`todoist-priority-p${i}`);

        if (this._priorityLevel === 0) {
            this._setOptionLabel(this._priorityButton, null);
        } else {
            this._setOptionLabel(this._priorityButton, `P${this._priorityLevel}`);
            this._priorityButton.add_style_class_name(`todoist-priority-p${this._priorityLevel}`);
        }
    }

    _setDate(date) {
        this._selectedDate = date;
        this._datePicker.setSelected(date);

        if (!date) {
            this._setOptionLabel(this._dateButton, null);
            this._dateButton.remove_style_class_name('todoist-add-task-option-button-active');
            return;
        }

        this._setOptionLabel(this._dateButton, formatPickedDate(date));
        this._dateButton.add_style_class_name('todoist-add-task-option-button-active');
    }

    open() {
        if (this.state === ModalDialog.State.OPENED ||
            this.state === ModalDialog.State.OPENING)
            return super.open();

        this.dialogLayout.scale_x = 0.94;
        this.dialogLayout.scale_y = 0.94;
        const opened = super.open();
        if (opened) {
            this.dialogLayout.ease({
                scale_x: 1,
                scale_y: 1,
                duration: 260,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        }
        return opened;
    }

    _submit() {
        if (!this._addButton.reactive)
            return;

        const text = this._entry.get_text().trim();
        if (!text)
            return;

        const timeText = this._timeEntry.get_text().trim();
        let time = null;
        if (timeText) {
            const match = timeText.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
            if (!match) {
                Main.notify('Todoist for GNOME', 'Time must be in hh:mm format.');
                this._timeEntry.grab_key_focus();
                return;
            }
            time = {hour: Number(match[1]), minute: Number(match[2])};
        }

        this._entry.reactive = false;
        this._addButton.reactive = false;

        const explicit = {
            projectId: this._projectPicker.projectId,
            priority: this._priorityLevel > 0 ? (5 - this._priorityLevel) : null,
            dueDate: null,
            dueDatetime: null,
        };

        if (this._selectedDate || time) {
            const date = this._selectedDate ?? new Date();
            const isoDate = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

            if (time)
                explicit.dueDatetime = `${isoDate}T${pad2(time.hour)}:${pad2(time.minute)}:00`;
            else
                explicit.dueDate = isoDate;
        }

        this._onSubmit(text, explicit, ok => {
            if (!this._entry)
                return;
            if (ok) {
                this.close();
            } else {
                this._entry.reactive = true;
                this._addButton.reactive = true;
                this._entry.grab_key_focus();
            }
        }, this._attachment);
    }
});

class ScrollableTaskSection extends PopupMenu.PopupMenuSection {
    constructor() {
        super();

        this.actor = createScrollView(this.box, 'todoist-task-list');
        this.actor._delegate = this;
    }

    showRow(item) {
        scrollToItem(this.actor, item);
    }
}

const TodoistIndicator = GObject.registerClass(
class TodoistIndicator extends PanelMenu.Button {
    _init(extension, settings) {
        super._init(0.0, 'Todoist Tasks', false);

        this._extension = extension;
        this._settings = settings;
        this._pendingSources = new Set();
        this._signalConnections = [];
        this._destinationProjects = [];
        this._projectRequest = null;
        this._taskRequest = null;
        this._taskRows = new Map();
        this._completingTasks = new Set();
        this._emptyTaskItem = null;
        this._addTaskDialog = null;

        const icon = new St.Icon({
            gicon: Gio.icon_new_for_string(
                GLib.build_filenamev([extension.path, 'images', 'logo.svg'])),
            icon_size: 16,
            style_class: 'system-status-icon',
        });
        this.add_child(icon);

        this._session = new Soup.Session();

        this.menu.box.add_style_class_name('todoist-menu-box');

        const header = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        header.add_style_class_name('todoist-header');
        this._projectFilter = new ProjectPicker(ALL_PROJECTS_OPTION, {onSelect: () => this._filterTasks()});
        header.add_child(this._projectFilter);
        this.menu.addMenuItem(header);

        this._taskSection = new ScrollableTaskSection();
        this.menu.addMenuItem(this._taskSection);

        // Quick-add row: a text field plus a button, sitting right before
        // the "Open Todoist" / "Open Settings" items.
        this.menu.addMenuItem(this._buildQuickAddRow());

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._openAppItem = new PopupMenu.PopupMenuItem('Open Todoist');
        this._connectOwned(this._openAppItem, 'activate', () => this._openApp());
        this.menu.addMenuItem(this._openAppItem);

        this._settingsItem = new PopupMenu.PopupMenuItem('Open Settings');
        this._connectOwned(this._settingsItem, 'activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(this._settingsItem);

        // Tasks are fetched every time the menu is opened, not just once on
        // enable(). On close we clear the items right away so stale data
        // doesn't flash on the next open.
        this._connectOwned(this.menu, 'open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._loadProjects();
                this._loadTasks();
            } else {
                this._taskRequest?.cancel();
                this._projectFilter.close();
                this._quickAddProjects.close();
                this._clearTasks();
            }
        });
        this._connectOwned(settings, 'changed::api-token', () => {
            this._projectRequest?.cancel();
            this._projectRequest = null;
            this._completingTasks.clear();
            this._setProjects([]);
            if (this.menu.isOpen || this._addTaskDialog)
                this._loadProjects();
            if (this.menu.isOpen)
                this._loadTasks();
        });

        this._addPlaceholder('Click to load tasks');
    }

    _connectOwned(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._signalConnections.push([object, id]);
        return id;
    }

    _buildQuickAddRow() {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        item.add_style_class_name('todoist-quickadd-row');

        const box = new St.BoxLayout({x_expand: true});

        const entry = new St.Entry({
            style_class: 'todoist-quickadd-entry',
            hint_text: 'Add a task...',
            can_focus: true,
            x_expand: true,
        });
        entry.clutter_text.set_activatable(true);
        this._quickAddEntry = entry;
        this._connectOwned(entry.clutter_text, 'activate', () => this._quickAddTask(entry));
        box.add_child(entry);

        const addButton = new St.Button({
            style_class: 'todoist-quickadd-button',
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        addButton.child = new St.Icon({icon_name: 'list-add-symbolic', icon_size: 14});
        this._quickAddButton = addButton;
        this._connectOwned(addButton, 'clicked', () => this._quickAddTask(entry));
        box.add_child(addButton);

        const content = new St.BoxLayout({
            ...VERTICAL_BOX_LAYOUT,
            style_class: 'todoist-quickadd-content',
            x_expand: true,
        });
        content.add_child(box);
        this._quickAddProjects = new ProjectPicker(INBOX_OPTION);
        content.add_child(this._quickAddProjects);
        item.add_child(content);
        return item;
    }

    _quickAddTask(entry) {
        if (!entry.reactive)
            return;

        const content = entry.get_text().trim();
        if (!content)
            return;

        entry.reactive = false;
        this._createTask(content, ok => {
            entry.reactive = true;
            if (ok) {
                entry.set_text('');
                if (this.menu.isOpen)
                    entry.grab_key_focus();
            }
        }, {projectId: this._quickAddProjects.projectId});
    }

    // Shared by both ways of adding a task (the in-menu quick-add row and
    // the global-shortcut dialog). `explicit` carries the destination and priority/date/time
    // picked via the dialog's pill buttons, if any - it wins over whatever
    // is typed inline in `content` (e.g. "!!2", "12.31.2026", "18:00").
    // `callback(ok)` is called once we know whether the task was created.
    _createTask(content, callback, explicit = {}, attachment = null) {
        if (!this._session) {
            Main.notify('Todoist for GNOME', 'The extension was reloaded. Reopen the dialog and try again.');
            callback?.(false);
            return;
        }

        const token = this._settings.get_string('api-token');
        if (!token) {
            Main.notify('Todoist for GNOME', 'No token set. Open the extension settings.');
            callback?.(false);
            return;
        }

        const parsed = parseTaskInput(content);
        if (!parsed.content) {
            callback?.(false);
            return;
        }

        const payload = {content: parsed.content};
        if (explicit.projectId !== null && explicit.projectId !== undefined)
            payload.project_id = explicit.projectId;

        const priority = explicit.priority ?? parsed.priority;
        if (priority)
            payload.priority = priority;

        if (explicit.dueDatetime)
            payload.due_datetime = explicit.dueDatetime;
        else if (explicit.dueDate)
            payload.due_date = explicit.dueDate;
        else if (parsed.dueDatetime)
            payload.due_datetime = parsed.dueDatetime;
        else if (parsed.dueDate)
            payload.due_date = parsed.dueDate;

        const message = Soup.Message.new('POST', API_URL);
        message.request_headers.append('Authorization', `Bearer ${token}`);
        const body = new TextEncoder().encode(JSON.stringify(payload));
        message.set_request_body_from_bytes('application/json', new GLib.Bytes(body));

        this._session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            null,
            (session, result) => {
                if (!this._session)
                    return;
                let bytes;
                try {
                    bytes = session.send_and_read_finish(result);
                } catch (e) {
                    Main.notify('Todoist for GNOME', `Failed to add the task: ${e.message}`);
                    callback?.(false);
                    return;
                }

                const status = message.get_status();
                if (status === Soup.Status.OK || status === Soup.Status.CREATED) {
                    let newTaskId = null;
                    try {
                        const text = new TextDecoder('utf-8').decode(bytes.get_data());
                        newTaskId = JSON.parse(text)?.id ?? null;
                    } catch (e) {
                        // Task was still created even if we couldn't parse
                        // the response - we just skip the "just added"
                        // animation below in that case.
                    }

                    if (this.menu.isOpen)
                        this._loadTasks(newTaskId);
                    if (attachment && newTaskId) {
                        // The task is already safely created. Close the modal
                        // now and upload the document in the background so a
                        // large or slow file cannot hold the UI hostage.
                        callback?.(true);
                        Main.notify('Todoist for GNOME', 'Task created. Uploading document…');
                        this._uploadTaskAttachment(attachment, newTaskId);
                    }
                    else {
                        if (attachment)
                            Main.notify('Todoist for GNOME', 'Task created, but its document could not be attached.');
                        callback?.(true);
                    }
                } else {
                    Main.notify('Todoist for GNOME', `Failed to add the task (HTTP ${status})`);
                    callback?.(false);
                }
            }
        );
    }

    _uploadTaskAttachment(file, taskId) {
        const token = this._settings.get_string('api-token');
        const fail = message => {
            Main.notify('Todoist for GNOME', `Task created, but the document could not be attached: ${message}`);
        };

        if (!this._session) {
            fail('The extension was reloaded before the upload started.');
            return;
        }

        file.load_contents_async(null, (source, result) => {
            let contents;
            try {
                const [loaded, data] = source.load_contents_finish(result);
                if (!loaded) {
                    fail('Could not read the selected document.');
                    return;
                }
                contents = data;
            } catch (e) {
                fail(e.message);
                return;
            }

            const filename = file.get_basename();
            const [contentType] = Gio.content_type_guess(filename, contents);
            const mimeType = Gio.content_type_get_mime_type(contentType) ?? 'application/octet-stream';
            const upload = Soup.Message.new('POST', 'https://api.todoist.com/api/v1/uploads');
            upload.request_headers.append('Authorization', `Bearer ${token}`);
            upload.request_headers.append('X-File-Name', filename.replace(/[\r\n]/g, ' '));
            upload.set_request_body_from_bytes(mimeType, new GLib.Bytes(contents));

            this._session.send_and_read_async(upload, GLib.PRIORITY_DEFAULT, null, (session, uploadResult) => {
                let uploadBytes;
                try {
                    uploadBytes = session.send_and_read_finish(uploadResult);
                } catch (e) {
                    fail(e.message);
                    return;
                }
                if (upload.get_status() < 200 || upload.get_status() >= 300) {
                    fail(`Todoist upload returned HTTP ${upload.get_status()}`);
                    return;
                }

                let attachment;
                try {
                    attachment = JSON.parse(new TextDecoder('utf-8').decode(uploadBytes.get_data()));
                } catch (e) {
                    fail('Todoist returned an unreadable upload response');
                    return;
                }

                if (!attachment.file_url) {
                    fail('Todoist did not return a URL for the uploaded file');
                    return;
                }

                const comment = Soup.Message.new('POST', 'https://api.todoist.com/api/v1/comments');
                comment.request_headers.append('Authorization', `Bearer ${token}`);
                const commentBody = {
                    task_id: taskId,
                    content: `📎 ${attachment.file_name ?? filename}`,
                    attachment: {
                        file_name: attachment.file_name ?? filename,
                        file_type: attachment.file_type ?? mimeType,
                        file_url: attachment.file_url,
                        resource_type: attachment.resource_type ?? 'file',
                    },
                };
                comment.set_request_body_from_bytes('application/json', new GLib.Bytes(
                    new TextEncoder().encode(JSON.stringify(commentBody))));
                this._session.send_and_read_async(comment, GLib.PRIORITY_DEFAULT, null, (commentSession, commentResult) => {
                    let commentBytes;
                    try {
                        commentBytes = commentSession.send_and_read_finish(commentResult);
                    } catch (e) {
                        fail(e.message);
                        return;
                    }
                    if (comment.get_status() < 200 || comment.get_status() >= 300) {
                        const responseText = new TextDecoder('utf-8').decode(commentBytes.get_data());
                        let detail = responseText;
                        try {
                            const error = JSON.parse(responseText);
                            detail = error.error ?? error.message ?? responseText;
                        } catch (e) {
                            // Keep Todoist's response text for actionable errors.
                        }
                        fail(`Todoist rejected the attachment (HTTP ${comment.get_status()}): ${detail.slice(0, 300)}`);
                        return;
                    }

                    let createdComment;
                    try {
                        createdComment = JSON.parse(new TextDecoder('utf-8').decode(commentBytes.get_data()));
                    } catch (e) {
                        fail('Todoist accepted the request but returned an unreadable comment response');
                        return;
                    }
                    if (!createdComment.file_attachment?.file_url) {
                        fail('Todoist created no file attachment on the task comment');
                        return;
                    }
                    Main.notify('Todoist for GNOME', `Attached ${createdComment.file_attachment.file_name ?? filename} to the task comment.`);
                });
            });
        });
    }

    showAddTaskDialog() {
        if (this._addTaskDialog)
            return;

        // Wrapped in try/catch so that if building the dialog ever throws,
        // the failure surfaces as a notification instead of just doing
        // nothing (that's how we caught the two St.ScrollView issues above).
        try {
            const dialog = new AddTaskDialog(
                (content, explicit, done, attachment) => this._createTask(content, done, explicit, attachment),
                this._extension.path, this._destinationProjects);
            this._addTaskDialog = dialog;
            dialog.connect('destroy', () => this._addTaskDialog = null);
            if (dialog.open())
                this._loadProjects();
            else
                dialog.destroy();
        } catch (e) {
            console.error(`Todoist for GNOME: failed to open the Add Task dialog: ${e.message}`);
            Main.notify('Todoist for GNOME', `Failed to open the Add Task dialog: ${e.message}`);
        }
    }

    async _fetchCollection(url, token, cancellable) {
        const items = [];
        let cursor = null;
        do {
            const pageUrl = cursor ? `${url}?cursor=${encodeURIComponent(cursor)}` : url;
            const message = Soup.Message.new('GET', pageUrl);
            message.request_headers.append('Authorization', `Bearer ${token}`);
            const bytes = await new Promise((resolve, reject) => {
                this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (session, result) => {
                    try {
                        resolve(session.send_and_read_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            if (cancellable.is_cancelled())
                return [];

            const status = message.get_status();
            if (status === Soup.Status.UNAUTHORIZED || status === Soup.Status.FORBIDDEN)
                throw new Error('Invalid token. Check the extension settings.');
            if (status !== Soup.Status.OK)
                throw new Error(`HTTP ${status}`);

            const data = JSON.parse(new TextDecoder('utf-8').decode(bytes.get_data()));
            items.push(...(data.results ?? data));
            cursor = data.next_cursor;
        } while (cursor);
        return items;
    }

    async _loadProjects() {
        const token = this._settings.get_string('api-token');
        if (!token || this._projectRequest)
            return;

        const request = new Gio.Cancellable();
        this._projectRequest = request;
        try {
            const projects = await this._fetchCollection(PROJECTS_URL, token, request);
            if (!request.is_cancelled())
                this._setProjects(projects);
        } catch (e) {
            if (!request.is_cancelled() && (this.menu.isOpen || this._addTaskDialog))
                Main.notify('Todoist for GNOME', `Could not load projects: ${e.message}`);
        } finally {
            if (this._projectRequest === request)
                this._projectRequest = null;
        }
    }

    _setProjects(projects) {
        const options = projects.map(project => ({
            id: String(project.id),
            name: project.name,
            inbox: project.inbox_project === true,
        })).sort((a, b) => Number(b.inbox) - Number(a.inbox));
        this._destinationProjects = options.filter(project => !project.inbox);
        this._projectFilter.setOptions(options);
        this._quickAddProjects.setOptions(this._destinationProjects);
        this._addTaskDialog?.setProjects(this._destinationProjects);
        this._filterTasks();
    }

    _openApp() {
        const desktopFile = this._settings.get_string('app-desktop-file');
        if (!desktopFile) {
            Main.notify('Todoist for GNOME', 'No application selected in the extension settings.');
            return;
        }

        try {
            const appInfo = Gio.DesktopAppInfo.new_from_filename(desktopFile);
            if (!appInfo)
                throw new Error('could not read the .desktop file');
            appInfo.launch([], null);
        } catch (e) {
            Main.notify('Todoist for GNOME', `Failed to launch the application: ${e.message}`);
        }
    }

    // Opens a given task directly, jumping straight into it rather than
    // just opening Todoist in general.
    //
    // We first try the "todoist://" deep link - if the desktop app is
    // installed and registered as its handler, this opens the task right
    // inside it. If nothing is registered for that scheme (common with some
    // Flatpak/Snap installs, or if only the web app is used), we fall back
    // to the task's regular web URL, which always works in the default
    // browser.
    _openTask(task) {
        const deepLink = `todoist://item?id=${task.id}`;
        const webUrl = TODOIST_WEB_TASK_URL(task.id);

        try {
            if (Gio.AppInfo.launch_default_for_uri(deepLink, null))
                return;
        } catch (e) {
            // No handler for todoist:// links - fall through to the web URL.
        }

        try {
            Gio.AppInfo.launch_default_for_uri(webUrl, null);
        } catch (e) {
            Main.notify('Todoist for GNOME', `Failed to open the task: ${e.message}`);
        }
    }

    _addPlaceholder(text) {
        this._clearTasks();
        this._taskSection.addMenuItem(new PopupMenu.PopupMenuItem(text, {reactive: false}));
    }

    _clearTasks() {
        this._emptyTaskItem = null;
        this._taskRows.clear();
        this._taskSection.removeAll();
    }

    // `highlightTaskId`, when set, plays the "just added" animation on that
    // task once the freshly-fetched list is rendered (see _renderTasks).
    async _loadTasks(highlightTaskId = null) {
        this._taskRequest?.cancel();
        this._taskRequest = null;
        const token = this._settings.get_string('api-token');
        if (!token) {
            this._showError('No token set. Open the extension settings.');
            return;
        }

        this._addPlaceholder('Loading...');

        const request = new Gio.Cancellable();
        this._taskRequest = request;
        try {
            const tasks = await this._fetchCollection(API_URL, token, request);
            if (!request.is_cancelled())
                this._renderTasks(tasks, highlightTaskId);
        } catch (e) {
            if (!request.is_cancelled())
                this._showError(e.message);
        } finally {
            if (this._taskRequest === request)
                this._taskRequest = null;
        }
    }

    _renderTasks(tasks, highlightId) {
        this._clearTasks();

        const sorted = [...tasks].sort(compareTasks);
        for (const task of sorted) {
            const row = this._buildTaskItem(task);
            this._taskRows.set(task.id, row);
            this._taskSection.addMenuItem(row.item);
        }
        this._emptyTaskItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._taskSection.addMenuItem(this._emptyTaskItem);
        this._filterTasks();

        const highlightItem = this._taskRows.get(highlightId)?.item;
        if (highlightItem?.visible)
            this._animateTaskAdded(highlightItem);
    }

    _filterTasks() {
        if (!this._emptyTaskItem)
            return;

        const projectId = this._projectFilter.projectId;
        let hasTasks = false;
        for (const {task, item} of this._taskRows.values()) {
            item.visible = projectId === null || String(task.project_id) === projectId;
            hasTasks ||= item.visible;
        }
        this._emptyTaskItem.label.text = projectId === null ? 'No active tasks' : 'No active tasks in this project';
        this._emptyTaskItem.visible = !hasTasks;
    }

    _buildTaskItem(task) {
        const item = new PopupMenu.PopupBaseMenuItem({activate: false, can_focus: false});
        item.remove_style_class_name('popup-inactive-menu-item');
        item.add_style_class_name(priorityStyleClass(task.priority));
        item.add_style_class_name('todoist-task-row');
        item.connect('activate', () => this._openTask(task));

        const row = new St.BoxLayout({x_expand: true});

        const textBox = new St.BoxLayout({...VERTICAL_BOX_LAYOUT, x_expand: true});

        const titleLabel = new St.Label({
            text: task.content,
            style_class: 'todoist-task-title',
        });
        titleLabel.clutter_text.set_line_wrap(true);
        titleLabel.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        titleLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.NONE);
        titleLabel.set_width(TITLE_WRAP_WIDTH);
        textBox.add_child(titleLabel);

        const metaParts = [];
        if (task.due) {
            const hasTime = typeof task.due.date === 'string' && task.due.date.includes('T');
            const recurring = task.due.is_recurring ? ' 🔁' : '';
            metaParts.push(`📅 ${formatDate(task.due.date, hasTime)}${recurring}`);
        }
        if (task.deadline)
            metaParts.push(`⏳ due ${formatDate(task.deadline.date, false)}`);

        if (metaParts.length > 0) {
            const metaLabel = new St.Label({
                text: metaParts.join('   '),
                style_class: 'todoist-task-meta',
            });
            // Set opacity directly on the actor (not just via CSS) so the
            // dimming reliably applies regardless of theme rules.
            metaLabel.opacity = META_OPACITY;
            textBox.add_child(metaLabel);
        }

        const actions = new St.BoxLayout({y_align: Clutter.ActorAlign.START});
        const openButton = new St.Button({
            style_class: 'todoist-open-task',
            can_focus: true,
            x_expand: true,
            child: textBox,
            label_actor: titleLabel,
        });
        openButton.connect('clicked', () => item.activate(Clutter.get_current_event()));
        row.add_child(openButton);
        row.add_child(actions);
        item.add_child(row);

        const preview = clampToLines(titleLabel, TITLE_WRAP_WIDTH, TITLE_MAX_LINES);
        if (preview !== task.content) {
            titleLabel.text = preview;
            const arrow = new St.Icon({icon_name: 'pan-down-symbolic', icon_size: 16});
            const expandButton = new St.Button({
                style_class: 'todoist-expand-button',
                accessible_name: 'Expand task title',
                can_focus: true,
                track_hover: true,
                child: arrow,
            });
            let expanded = false;
            expandButton.connect('clicked', () => {
                expanded = !expanded;
                titleLabel.text = expanded ? task.content : preview;
                arrow.icon_name = expanded ? 'pan-up-symbolic' : 'pan-down-symbolic';
                expandButton.accessible_name = expanded ? 'Collapse task title' : 'Expand task title';
            });
            actions.add_child(expandButton);
        }
        const completeButton = this._buildCompleteButton(task);
        actions.add_child(completeButton);
        if (this._completingTasks.has(task.id)) {
            completeButton.reactive = false;
            item.add_style_class_name('todoist-task-completing');
        }
        for (const button of [openButton, ...actions.get_children()])
            button.connect('key-focus-in', () => this._taskSection.showRow(item));
        return {task, item, completeButton};
    }

    // Small round button on the right of each task that marks it done via the API.
    _buildCompleteButton(task) {
        const button = new St.Button({
            style_class: 'todoist-complete-button',
            accessible_name: 'Complete task',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.END,
        });
        button.connect('clicked', () => this._completeTask(task));
        return button;
    }

    _runAfter(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._pendingSources.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._pendingSources.add(id);
    }

    // Green flash on the button, then the row slides away to the left and
    // fades out ("slips away"), then the empty space it leaves behind
    // collapses.
    _animateTaskCompleted({task, item, completeButton}) {
        const removeRow = () => {
            if (this._taskRows.get(task.id)?.item !== item)
                return;
            this._taskRows.delete(task.id);
            item.destroy();
            this._filterTasks();
        };
        if (!item.visible) {
            removeRow();
            return;
        }
        completeButton.add_style_class_name('todoist-complete-button-done');

        this._runAfter(COMPLETE_FLASH_MS, () => {
            if (this._taskRows.get(task.id)?.item !== item)
                return;
            item.ease({
                translation_x: -COMPLETE_SLIDE_DISTANCE,
                opacity: 0,
                duration: COMPLETE_SLIDE_MS,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    const [, naturalHeight] = item.get_preferred_height(-1);
                    item.set_height(naturalHeight);
                    item.ease({
                        height: 0,
                        duration: COMPLETE_COLLAPSE_MS,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        onComplete: removeRow,
                    });
                },
            });
        });
    }

    // The reverse of _animateTaskCompleted: the row expands in from zero
    // height, then slides in from the left while fading in, with a brief
    // green tint (the "todoist-task-adding" class) marking it as new.
    _animateTaskAdded(item) {
        const [, naturalHeight] = item.get_preferred_height(-1);

        item.height = 0;
        item.opacity = 0;
        item.translation_x = -COMPLETE_SLIDE_DISTANCE;
        item.add_style_class_name('todoist-task-adding');

        item.ease({
            height: naturalHeight,
            duration: COMPLETE_COLLAPSE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                item.set_height(-1);
                item.ease({
                    translation_x: 0,
                    opacity: 255,
                    duration: COMPLETE_SLIDE_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => item.remove_style_class_name('todoist-task-adding'),
                });
            },
        });
    }

    _completeTask(task) {
        const token = this._settings.get_string('api-token');
        if (!token) {
            Main.notify('Todoist for GNOME', 'No token set. Open the extension settings.');
            return;
        }

        const row = this._taskRows.get(task.id);
        if (!row || this._completingTasks.has(task.id))
            return;
        this._completingTasks.add(task.id);
        row.completeButton.reactive = false;
        row.item.add_style_class_name('todoist-task-completing');

        const message = Soup.Message.new('POST', `${API_URL}/${task.id}/close`);
        message.request_headers.append('Authorization', `Bearer ${token}`);

        this._session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            null,
            (session, result) => {
                if (!this._session || token !== this._settings.get_string('api-token'))
                    return;

                this._completingTasks.delete(task.id);
                const currentRow = this._taskRows.get(task.id);
                const fail = error => {
                    if (currentRow) {
                        currentRow.completeButton.reactive = true;
                        currentRow.item.remove_style_class_name('todoist-task-completing');
                    }
                    Main.notify('Todoist for GNOME', `Failed to complete the task: ${error}`);
                };
                try {
                    session.send_and_read_finish(result);
                } catch (e) {
                    fail(e.message);
                    return;
                }

                const status = message.get_status();
                // The close endpoint returns 204 No Content on success.
                if (status === Soup.Status.NO_CONTENT || status === Soup.Status.OK) {
                    if (currentRow)
                        this._animateTaskCompleted(currentRow);
                    else if (this.menu.isOpen && this._taskRequest)
                        this._loadTasks();
                } else {
                    fail(`HTTP ${status}`);
                }
            }
        );
    }

    _showError(msg) {
        this._addPlaceholder(`Error: ${msg}`);
    }

    destroy() {
        for (const [object, id] of this._signalConnections)
            object.disconnect(id);
        this._signalConnections = [];
        this._addTaskDialog?.popModal();
        this._addTaskDialog?.destroy();
        this._projectRequest?.cancel();
        this._taskRequest?.cancel();
        this._session?.abort();
        this._session = null;

        for (const id of this._pendingSources)
            GLib.Source.remove(id);
        this._pendingSources.clear();
        this._taskRows.clear();

        this._quickAddEntry?.destroy();
        this._quickAddEntry = null;
        this._quickAddButton?.destroy();
        this._quickAddButton = null;
        this._openAppItem = null;
        this._settingsItem = null;
        this._taskSection = null;
        this._extension = null;
        this._settings = null;

        super.destroy();
    }
});

// Measure a copy of the text layout so finding the preview leaves the label intact.
function clampToLines(label, maxWidth, maxLines) {
    const originalText = label.text;
    const layout = label.clutter_text.get_layout().copy();
    layout.set_width(maxWidth * Pango.SCALE);
    layout.set_wrap(Pango.WrapMode.WORD_CHAR);
    layout.set_ellipsize(Pango.EllipsizeMode.NONE);
    if (layout.get_line_count() <= maxLines)
        return originalText;

    const characters = Array.from(originalText);
    let low = 1;
    let high = characters.length;
    let best = '…';

    while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = `${characters.slice(0, mid).join('').trimEnd()}…`;
        layout.set_text(candidate, -1);

        if (layout.get_line_count() <= maxLines) {
            best = candidate;
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }

    return best;
}

// API priority scale: 4 = P1 (most urgent) ... 1 = P4 (default, no priority).
// Rendered as a style_class background rather than an emoji, applied to the
// whole menu item.
function priorityStyleClass(priority) {
    switch (priority) {
    case 4: return 'todoist-priority-p1';
    case 3: return 'todoist-priority-p2';
    case 2: return 'todoist-priority-p3';
    default: return 'todoist-priority-p4';
    }
}

function taskDueTimestamp(task) {
    if (!task.due || !task.due.date)
        return null;
    const date = new Date(task.due.date);
    return Number.isNaN(date.getTime()) ? null : date.getTime();
}

// Primary sort by due date (earlier first, no date goes last); ties are
// broken by priority (4 → 1, i.e. P1 above P4).
function compareTasks(a, b) {
    const aDue = taskDueTimestamp(a);
    const bDue = taskDueTimestamp(b);

    if (aDue === null && bDue !== null)
        return 1;
    if (aDue !== null && bDue === null)
        return -1;
    if (aDue !== null && bDue !== null && aDue !== bDue)
        return aDue - bDue;

    return b.priority - a.priority;
}

function formatDate(dateStr, withTime) {
    try {
        const date = new Date(dateStr);
        if (Number.isNaN(date.getTime()))
            return dateStr;

        const opts = withTime
            ? {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}
            : {day: 'numeric', month: 'short'};
        // `undefined` locale means "use the system locale" instead of
        // hard-coding one.
        return new Intl.DateTimeFormat(undefined, opts).format(date);
    } catch (e) {
        return dateStr;
    }
}

export default class TodoistPanelExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._indicator = new TodoistIndicator(this, this._settings);
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        Main.wm.addKeybinding(
            'add-task-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._indicator?.showAddTaskDialog()
        );
    }

    disable() {
        Main.wm.removeKeybinding('add-task-shortcut');

        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }
}
