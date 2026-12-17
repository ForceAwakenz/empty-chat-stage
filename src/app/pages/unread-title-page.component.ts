import { Component, OnDestroy, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { WidgetInspector } from '../harness/widget-inspector.service';
import { WidgetHooks } from '../harness/widget-hooks';
import { WidgetStatePanelComponent } from '../harness/widget-state-panel.component';
import { EventLogComponent } from '../harness/event-log.component';
import {
  START_HIDDEN_KEY,
  StatusFrame,
  TitleEntry,
  consumeStartedHidden,
  injectMessage,
  isSimulated,
  onTap,
  probeWidget,
  realVisibilityState,
  setHarnessTitle,
  simHide,
  simShow,
  visibilityLabel,
} from '../harness/unread-title';

type Mode = 'visible' | 'sim' | 'real';
type VerdictState = 'PASS' | 'FAIL' | 'WAIT';
type InjectKind = 'text' | 'echo' | 'userInput';
// [true | false | null, detail]: null means WAIT.
type Check = [boolean | null, string];

interface LogEntry {
  time: Date;
  text: string;
}

interface Control {
  label: string;
  secondary?: boolean;
  run: () => void;
}

interface StatusRow {
  label: string;
  value: string;
  state?: 'pass' | 'fail';
}

interface VerdictRow {
  id: string;
  label: string;
  manual: boolean;
  state: VerdictState;
  detail: string;
}

interface Frame extends StatusFrame {
  t: number;
  hid: boolean;
}

interface ReceivedMessage {
  t: number;
  type: string;
  focused: boolean;
  audio: boolean;
}

interface Sound {
  t: number;
  hid: boolean;
}

// One hidden period (or one visible probe) with everything observed in it.
interface Episode {
  mode: Mode;
  t0: number;
  endT: number;
  done: boolean;
  base: string;
  baseStart: string;
  open: boolean;
  focused: boolean;
  audio: boolean;
  badge: number;
  badgeEnd: number;
  title500: string;
  renameT: number;
  msgs: ReceivedMessage[];
  ids: string[];
  uiIds: string[];
  frames: Frame[];
  titles: TitleEntry[];
  sounds: Sound[];
  flags: { startHidden?: boolean; renamed?: boolean; echo?: boolean; userInput?: boolean };
}

interface AutoRule {
  id: string;
  label: string;
  hint: string;
  pick: (episode: Episode) => boolean;
  check: (episode: Episode) => Check;
}

interface ManualRule {
  id: string;
  label: string;
  manual: true;
}

type Rule = AutoRule | ManualRule;

// Not prefixed with "sp" so "reset visitor" keeps the manual verdicts.
const MANUAL_KEY = 'chatStage.unreadTitle.manual';
const RENAMED = 'QA-78246 renamed by site';
const CONTENT_TYPES = ['text', 'image', 'document', 'carousel'];
const REFRESH_MS = 500;
const LOG_LIMIT = 80;
const NO_RESULT: Record<string, string> = {};

const isHidden = (episode: Episode) => episode.mode !== 'visible';
const count = (episode: Episode) => episode.msgs.length;
const quote = (value: unknown): string => JSON.stringify(value);
const fmt = (base: string, k: number) => (base ? `(${k}) ${base}` : `(${k})`);
const widgetTitles = (episode: Episode) => episode.titles.filter((entry) => entry.src === 'widget' && entry.hid);
const framesOf = (episode: Episode, type: string, hid: boolean) =>
  episode.frames.filter((frame) => frame.type === type && frame.hid === hid);
const ids = (frames: Frame[]) =>
  frames.map((frame) => frame.id).filter((id, index, all) => all.indexOf(id) === index);

function checkTitles(episode: Episode): Check {
  const got = widgetTitles(episode).map((entry) => entry.title);
  const want: string[] = [];
  for (let k = 1; k <= count(episode); k++) want.push(fmt(episode.baseStart, k));
  return [got.join('\n') === want.join('\n'), `N=${count(episode)}, titles: ${got.map(quote).join(' > ') || 'none'}`];
}

function checkRestore(episode: Episode): Check {
  return [episode.title500 === episode.base, `at return + 500 ms: ${quote(episode.title500)}, want ${quote(episode.base)}`];
}

function readIdsAfterReturn(episode: Episode): string[] {
  return ids(episode.frames.filter((frame) => frame.type === 'read' && !frame.hid && frame.t <= episode.endT + 2000));
}

function checkOpenHidden(episode: Episode): Check {
  const readHidden = framesOf(episode, 'read', true).length;
  const delivered = ids(framesOf(episode, 'delivered', true));
  const readAfter = readIdsAfterReturn(episode);
  const noDelivered = episode.ids.filter((id) => !delivered.includes(id));
  const noRead = episode.ids.filter((id) => !readAfter.includes(id));
  return [
    !readHidden && episode.ids.length >= count(episode) && !noDelivered.length && !noRead.length,
    `messages: ${episode.ids.length}, read while hidden: ${readHidden}, no delivered: ${noDelivered.length}, no read after return: ${noRead.length}`,
  ];
}

function checkCollapsed(episode: Episode): Check {
  const first = widgetTitles(episode)[0];
  const firstOk = !!first && first.title === fmt(episode.baseStart, 1);
  const reads = episode.frames.filter((frame) => frame.type === 'read').length;
  const restore = checkRestore(episode);
  const ok = firstOk && !!restore[0] && episode.badgeEnd >= episode.badge + count(episode) && !reads;
  return [
    ok,
    `first title: ${quote(first?.title)}, badge ${episode.badge} > ${episode.badgeEnd}, read frames: ${reads}, ${restore[1]}`,
  ];
}

function checkRenamed(episode: Episode): Check {
  const after = widgetTitles(episode).filter((entry) => entry.t > episode.renameT);
  const renamed = new RegExp(`^\\(\\d+\\) ${RENAMED}$`);
  return [
    episode.title500 === RENAMED && after.length > 0 && after.every((entry) => renamed.test(entry.title)),
    `final: ${quote(episode.title500)}, after rename: ${after.map((entry) => quote(entry.title)).join(' > ') || 'none'}`,
  ];
}

function checkBackgroundLoad(episode: Episode): Check {
  const readHidden = framesOf(episode, 'read', true).length;
  const readAfter = framesOf(episode, 'read', false).filter((frame) => frame.t <= episode.endT + 2000).length;
  const titles = widgetTitles(episode).length;
  const detail = `read while hidden: ${readHidden}, read after return: ${readAfter}, title changes: ${titles}`;
  if (readHidden || titles) return [false, detail];
  return readAfter
    ? [true, detail]
    : [null, `no unread history. Operator sends QA-78246 history while collapsed, then E. ${detail}`];
}

const RULES: Rule[] = [
  {
    id: 'T1',
    label: 'Title "(k) base" per incoming message (req 1)',
    hint: 'Run Auto sim run',
    pick: (e) => isHidden(e) && count(e) > 0 && !e.flags.startHidden && !e.flags.renamed && !e.flags.echo,
    check: checkTitles,
  },
  {
    id: 'T2',
    label: 'Title restored on return (req 2)',
    hint: 'Run Auto sim run',
    pick: (e) => isHidden(e) && count(e) > 0 && !e.flags.startHidden,
    check: checkRestore,
  },
  {
    id: 'T3',
    label: 'Open + hidden: delivered, read after return (req 5)',
    hint: 'B, then Auto sim run',
    pick: (e) => isHidden(e) && e.open && count(e) > 0 && !e.flags.startHidden,
    check: checkOpenHidden,
  },
  {
    id: 'T4',
    label: 'Collapsed + hidden: (1), badge stays, no read (req 6)',
    hint: 'A, then Auto sim run',
    pick: (e) => isHidden(e) && !e.open && count(e) > 0,
    check: checkCollapsed,
  },
  {
    id: 'T5',
    label: 'Sound while hidden, input focused (req 4)',
    hint: 'Click the page once, B, click Simulate hidden in 5 s, then click the widget input and do not click again',
    pick: (e) => isHidden(e) && count(e) > 0 && e.msgs.every((message) => message.focused && message.audio),
    check: (e) => {
      const n = e.sounds.filter((sound) => sound.hid).length;
      return [n >= count(e), `every message received with input focused, sounds while hidden: ${n}, want >= ${count(e)}`];
    },
  },
  {
    id: 'T6',
    label: 'Visible + open: read at once, no title change (req 7)',
    hint: 'B, then Inject operator text in 3 s',
    pick: (e) => e.mode === 'visible' && e.open && count(e) > 0,
    check: (e) => {
      const reads = e.frames.filter((frame) => frame.type === 'read' && frame.t - e.t0 <= 1500).length;
      const delivered = framesOf(e, 'delivered', false).length;
      const titles = e.titles.filter((entry) => entry.src === 'widget' && entry.t - e.t0 <= 1500).length;
      return [reads >= 1 && !delivered && !titles, `read <= 1.5 s: ${reads}, delivered: ${delivered}, title changes: ${titles}`];
    },
  },
  {
    id: 'T7',
    label: 'Visible + input focused: no sound (req 8)',
    hint: 'Click the page once, B, Inject operator text in 3 s, click the widget input',
    pick: (e) => e.mode === 'visible' && e.open && count(e) > 0 && e.focused && e.audio,
    check: (e) => [!e.sounds.length, `sounds: ${e.sounds.length}`],
  },
  {
    id: 'T8',
    label: 'Own echo does not change the title (req 9)',
    hint: 'Simulate hidden, Inject own echo (also after text)',
    pick: (e) => isHidden(e) && !!e.flags.echo,
    check: (e) => {
      const n = widgetTitles(e).length;
      return [n === count(e), `title entries: ${n}, incoming messages: ${count(e)}`];
    },
  },
  {
    id: 'T9',
    label: 'Site title set while hidden is kept (req 3)',
    hint: 'Tick D, run Auto sim run',
    pick: (e) => !!e.flags.renamed,
    check: checkRenamed,
  },
  {
    id: 'T10',
    label: 'Empty title: "(k)" and back to "" (req 1, 2)',
    hint: 'C, then Auto sim run',
    pick: (e) => isHidden(e) && e.baseStart === '' && count(e) > 0 && !e.flags.renamed && !e.flags.echo,
    check: (e) => {
      const titles = checkTitles(e);
      return [titles[0] && e.title500 === '', `${titles[1]}, final: ${quote(e.title500)}`];
    },
  },
  {
    id: 'T11',
    label: 'Background load, widget open: no read while hidden (req 5)',
    hint: 'Operator sends QA-78246 history while collapsed, then E, wait 5 s, Simulate visible',
    pick: (e) => !!e.flags.startHidden,
    check: checkBackgroundLoad,
  },
  {
    id: 'T12',
    label: 'user_input while hidden: no read (req 5)',
    hint: 'B, Simulate hidden, Inject user_input (alone or after operator text), Simulate visible',
    pick: (e) => isHidden(e) && e.open && e.uiIds.length > 0 && !e.flags.startHidden,
    check: (e) => {
      const n = framesOf(e, 'read', true).length;
      const readAfter = readIdsAfterReturn(e);
      const noRead = e.uiIds.filter((id) => !readAfter.includes(id));
      return [!n && !noRead.length, `read while hidden: ${n}, user_input not read after return: ${noRead.length}`];
    },
  },
  {
    id: 'T13',
    label: 'Real tab run (req 1, 2, 4, 5)',
    hint: 'Arm real run, switch tab, return after 5 s',
    pick: (e) => e.mode === 'real' && count(e) > 0,
    check: (e) => {
      const parts = [e.flags.renamed ? checkRenamed(e) : checkTitles(e), checkRestore(e), e.open ? checkOpenHidden(e) : checkCollapsed(e)];
      return [parts.every((part) => part[0]), parts.map((part) => part[1]).join(' | ')];
    },
  },
  { id: 'M1', label: 'Operator UI: delivered while hidden, read after return (req 5)', manual: true },
  { id: 'M2', label: 'Real background sound, one per message (req 4)', manual: true },
  { id: 'M3', label: 'Two tabs: no (1) in tab 2 (req 9, N/A without backend echo)', manual: true },
];

function readManualResults(): Record<string, string> {
  try {
    return JSON.parse(sessionStorage.getItem(MANUAL_KEY) ?? '{}') ?? NO_RESULT;
  } catch {
    return NO_RESULT;
  }
}

function readStored(area: () => Storage, key: string): string {
  try {
    return area().getItem(key) ?? '-';
  } catch {
    return '-';
  }
}

@Component({
  selector: 'app-unread-title-page',
  standalone: true,
  imports: [DatePipe, WidgetStatePanelComponent, EventLogComponent],
  template: `
    <h1>#78246: unread count in the page title while the tab is hidden</h1>
    <p class="lead">
      While the tab is hidden, each new operator message puts <code>(k)</code> in front of the page title, and the title
      returns to normal when the visitor comes back. Messages that arrive while the tab is hidden are not marked
      read until the visitor returns.
    </p>
    <p class="muted">Branch <code>ft-78246-unread_page_title</code></p>

    <section class="card">
      <small class="muted">
        Fake operator messages are injected into the open WebSocket (memory only, reload removes them). Status frames
        for them never leave the browser. "Simulate hidden" overrides <code>document.hidden</code>; only a real tab
        switch proves real background behaviour (T13, M2).
      </small>
      <div class="columns">
        <div>
          <h4>Status</h4>
          <table class="kv">
            @for (row of statusRows(); track row.label) {
              <tr>
                <th>{{ row.label }}</th>
                <td [class]="row.state ?? ''">{{ row.value }}</td>
              </tr>
            }
          </table>
        </div>
        <div>
          <h4>One-time setup</h4>
          <ol>
            <li>Send in the widget: <code>QA-78246 start</code> <button class="secondary" (click)="copy('QA-78246 start')">Copy</button></li>
            <li>Click the page once (sets <code>audioRunning</code>).</li>
            <li>Operator: SendPulse, Chatbots, Live chat, the bot, Chats, test visitor.</li>
          </ol>
          <details>
            <summary>Manual operator steps</summary>
            <ul>
              <li>M1 / T3 real: B, focus input, Ctrl+Tab away. Operator sends <code>QA-78246 operator #1</code> <button class="secondary" (click)="copy('QA-78246 operator #1')">Copy</button> <code>QA-78246 operator #2</code> <button class="secondary" (click)="copy('QA-78246 operator #2')">Copy</button>. Wait 10 s: operator UI shows "delivered". Return: "read" within 5 s.</li>
              <li>T4 real: A, switch tabs. Operator sends <code>QA-78246 operator #3</code> <button class="secondary" (click)="copy('QA-78246 operator #3')">Copy</button>. Return: title restored, badge stays. Open widget: "read".</li>
              <li>T6 real: tab active, widget open. Operator sends <code>QA-78246 operator #4</code> <button class="secondary" (click)="copy('QA-78246 operator #4')">Copy</button>: read at once, title unchanged.</li>
              <li>T11: A. Operator sends <code>QA-78246 history</code> <button class="secondary" (click)="copy('QA-78246 history')">Copy</button>. Then E, wait 5 s, Simulate visible.</li>
              <li>M3: open this page in 2 tabs (same visitor). In tab 1 send <code>QA-78246 from tab 1</code> <button class="secondary" (click)="copy('QA-78246 from tab 1')">Copy</button>. Read the title log in tab 2.</li>
            </ul>
          </details>
        </div>
      </div>
    </section>

    <section class="card">
      <h3>Presets and controls</h3>
      <div class="actions">
        @for (control of presets; track control.label) {
          <button (click)="press(control)">{{ control.label }}</button>
        }
        <label class="check">
          <input type="checkbox" [checked]="renameWhileHidden()" (change)="renameWhileHidden.set(isChecked($event))" />
          D: site renames title while hidden
        </label>
        <button (click)="press(backgroundLoad)">{{ backgroundLoad.label }}</button>
      </div>
      <div class="actions">
        @for (control of simulation; track control.label) {
          <button (click)="press(control)">{{ control.label }}</button>
        }
      </div>
      <div class="actions">
        @for (control of injections; track control.label) {
          <button class="secondary" (click)="press(control)">{{ control.label }}</button>
        }
      </div>

      @if (!audioRunning()) {
        <p class="fail">
          No click since the last reload: the widget plays no sound until you click the page once (browser autoplay
          rule). T5, T7 and M2 need it.
        </p>
      }
    </section>

    <section class="card">
      <h3>Verdicts <small>(last finished episode per row)</small></h3>
      <table>
        @for (row of verdicts(); track row.id) {
          <tr>
            <td>{{ row.id }}</td>
            <td>{{ row.label }}</td>
            <td [class]="row.state.toLowerCase()">{{ row.state }}</td>
            <td>{{ row.detail }}</td>
            <td>
              @if (row.manual) {
                <button class="secondary" (click)="setManual(row.id, 'PASS')">PASS</button>
                <button class="secondary" (click)="setManual(row.id, 'FAIL')">FAIL</button>
              }
            </td>
          </tr>
        }
      </table>
    </section>

    <section class="card">
      <h3>Title log</h3>
      <ul class="log">
        @for (entry of log(); track $index) {
          <li><time>{{ entry.time | date: 'HH:mm:ss' }}</time> {{ entry.text }}</li>
        } @empty {
          <li class="muted">No title changes yet.</li>
        }
      </ul>
    </section>

    <div class="columns">
      <app-widget-state-panel />
      <app-event-log />
    </div>
  `,
  styles: `
    .lead { max-width: 75ch; font-size: 15px; }
    .lead code { word-break: normal; }
    .wait { color: var(--muted); font-weight: 600; }
    button:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
  `,
})
export class UnreadTitlePageComponent implements OnDestroy {
  private readonly inspector = inject(WidgetInspector);
  private readonly hooks = inject(WidgetHooks);
  private readonly pageTitle = inject(ActivatedRoute).snapshot.title ?? document.title;

  readonly renameWhileHidden = signal(false);
  readonly audioRunning = signal(!!window.audioRunning);
  readonly statusRows = signal<StatusRow[]>([]);
  readonly verdicts = signal<VerdictRow[]>([]);
  readonly log = signal<LogEntry[]>([]);

  private readonly manualResults = signal(readManualResults());
  private readonly pending = signal('');
  private episodes: Episode[] = [];
  private current: Episode | null = null;
  private armed = false;
  private sequence = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly refreshTimer = setInterval(() => this.refresh(), REFRESH_MS);
  private readonly unsubscribe: (() => void)[] = [];

  readonly presets: Control[] = [
    { label: 'A: Collapsed', run: () => this.collapse() },
    { label: 'B: Open', run: () => this.inspector.callApi('open') },
    { label: 'C: Empty title', run: () => this.setTitle('') },
  ];
  readonly backgroundLoad: Control = { label: 'E: Background load, widget open', run: () => this.loadInBackground() };

  readonly simulation: Control[] = [
    { label: 'Simulate hidden', run: simHide },
    { label: 'Simulate visible', run: simShow },
    // No further clicks after the countdown, so the widget input keeps its focus.
    { label: 'Simulate hidden in 5 s', run: () => this.countdown(5, 'hide', () => this.runAutoSequence()) },
    { label: 'Auto sim run', run: () => this.runAutoSequence() },
    { label: 'Arm real run', run: () => this.armRealRun() },
  ];

  readonly injections: Control[] = [
    { label: 'Inject operator text', run: () => this.inject('text') },
    { label: 'Inject own echo', run: () => this.inject('echo') },
    { label: 'Inject user_input (reload clears it)', run: () => this.inject('userInput') },
    { label: 'Inject operator text in 3 s (visible probe)', run: () => this.countdown(3, 'inject', () => this.probeVisible()) },
  ];

  private readonly onMessageReceived = (event: Event) => this.recordReceived((event as CustomEvent).detail?.type);

  constructor() {
    this.unsubscribe.push(
      onTap('status', (frame) => this.current?.frames.push({ ...frame, t: Date.now(), hid: document.hidden })),
      onTap('incoming', (message) => this.recordIncoming(message)),
      onTap('sound', () => this.current?.sounds.push({ t: Date.now(), hid: document.hidden })),
      onTap('title', (entry) => this.recordTitle(entry)),
      onTap('simcancel', () => this.addLog('simulation cancelled by real tab switch')),
      onTap('visibility', (event) => this.onVisibility(event)),
    );
    document.addEventListener('spMessageReceived', this.onMessageReceived);

    // The router writes the page title right after this constructor: start the episode after that write.
    if (consumeStartedHidden()) this.after(0, () => this.startBackgroundLoadEpisode());

    this.refresh();
  }

  ngOnDestroy(): void {
    clearInterval(this.refreshTimer);
    this.timers.forEach(clearTimeout);
    this.unsubscribe.forEach((off) => off());
    document.removeEventListener('spMessageReceived', this.onMessageReceived);
    // The simulation is page-wide: do not leave the other pages on a "hidden" document.
    simShow();
  }

  isChecked(event: Event): boolean {
    return (event.target as HTMLInputElement).checked;
  }

  press(control: Control): void {
    control.run();
    this.refresh();
  }

  copy(text: string): void {
    navigator.clipboard.writeText(text).catch(() => this.addLog('copy failed'));
  }

  setManual(id: string, value: string): void {
    const results = { ...this.manualResults(), [id]: value };
    this.manualResults.set(results);
    try {
      sessionStorage.setItem(MANUAL_KEY, JSON.stringify(results));
    } catch {
      // storage blocked: the verdict lives in memory only
    }
    this.refresh();
  }

  private after(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
  }

  private countdown(seconds: number, label: string, done: () => void): void {
    if (seconds === 0) {
      this.pending.set('');
      done();
      return;
    }
    this.pending.set(`${label} in ${seconds} s`);
    this.after(1000, () => this.countdown(seconds - 1, label, done));
  }

  private addLog(text: string): void {
    this.log.update((log) => [{ time: new Date(), text }, ...log].slice(0, LOG_LIMIT));
  }

  private setTitle(value: string): void {
    setHarnessTitle(value);
    if (this.current) this.current.base = value;
  }

  private startEpisode(mode: Mode): Episode | null {
    if (this.current) {
      this.addLog('episode still running, wait 2 s after return');
      return null;
    }
    const widget = probeWidget();
    this.current = {
      mode,
      t0: Date.now(),
      endT: 0,
      done: false,
      base: document.title,
      baseStart: document.title,
      open: widget.open,
      focused: widget.focused,
      audio: !!window.audioRunning,
      badge: parseInt(widget.badge, 10) || 0,
      badgeEnd: 0,
      title500: '',
      renameT: 0,
      msgs: [],
      ids: [],
      uiIds: [],
      frames: [],
      titles: [],
      sounds: [],
      flags: {},
    };
    this.episodes.push(this.current);
    return this.current;
  }

  private endEpisode(episode: Episode): void {
    episode.endT = Date.now();
    this.after(500, () => (episode.title500 = document.title));
    this.after(2000, () => {
      episode.badgeEnd = parseInt(probeWidget().badge, 10) || 0;
      episode.done = true;
      if (this.current === episode) this.current = null;
    });
  }

  private onVisibility(event: Event): void {
    if (!document.hidden) {
      if (this.current && !this.current.endT) this.endEpisode(this.current);
      return;
    }
    const mode = event.isTrusted ? 'real' : 'sim';
    if (this.startEpisode(mode) && this.armed && mode === 'real') {
      this.armed = false;
      this.injectAt([1000, 2500]);
    }
  }

  // Background load: the taps applied the hidden override before the widget loaded.
  private startBackgroundLoadEpisode(): void {
    const episode = this.startEpisode('sim');
    if (!episode) return;
    Object.assign(episode, { open: true, focused: false, badge: 0 });
    episode.flags.startHidden = true;
  }

  // Ids of operator content/user_input messages that arrive while hidden (T3, T12)
  private recordIncoming(message: unknown): void {
    const frame = message as { event?: string; data?: { _id: string; direction: number; message?: { type?: string } } };
    const data = frame?.event === 'message' ? frame.data : undefined;
    if (!this.current || !document.hidden || !data || data.direction !== 2) return;
    const type = data.message?.type ?? '';
    if (CONTENT_TYPES.includes(type)) this.current.ids.push(data._id);
    if (type === 'user_input') this.current.uiIds.push(data._id);
  }

  private recordTitle(entry: TitleEntry): void {
    this.current?.titles.push(entry);
    this.addLog(`${quote(entry.title)} [${entry.src}, ${visibilityLabel()}]`);
  }

  private recordReceived(type: string | undefined): void {
    const episode = this.current;
    if (!episode || !type) return;
    if (type === 'user_input') episode.flags.userInput = true;
    if (!CONTENT_TYPES.includes(type)) return;
    episode.msgs.push({ t: Date.now(), type, focused: probeWidget().focused, audio: !!window.audioRunning });
    if (episode.mode !== 'visible' && episode.msgs.length === 1 && this.renameWhileHidden()) {
      this.after(700, () => {
        if (this.current !== episode || !document.hidden) return;
        episode.flags.renamed = true;
        episode.renameT = Date.now();
        this.setTitle(RENAMED);
      });
    }
  }

  // Fake messages (shapes: messages.ts getMessageFromStack in onlinechats_client)
  private inject(kind: InjectKind): boolean {
    if (this.hooks.widgetSocket?.readyState !== WebSocket.OPEN) {
      this.addLog('WS not open: start a chat first');
      return false;
    }
    const ts = Date.now();
    const payloads: Record<InjectKind, Record<string, unknown>> = {
      text: {
        _id: `harness-op-${ts}-${++this.sequence}`,
        direction: 2,
        created_at: ts / 1000,
        message: { type: 'text', text: `QA-78246 fake #${this.sequence}` },
      },
      echo: {
        _id: `harness-echo-${ts}`,
        direction: 1,
        client_message_id: `harness-cmid-${ts}`,
        created_at: ts / 1000,
        message: { type: 'text', text: 'QA-78246 own echo' },
      },
      userInput: {
        _id: `harness-ui-${ts}`,
        direction: 2,
        created_at: ts / 1000,
        message: { type: 'user_input', text: 'QA-78246 email?', user_input: { variable_type: 'email', button_skip_status: 0 } },
      },
    };
    if (this.current && kind === 'echo') this.current.flags.echo = true;
    return injectMessage(this.hooks, payloads[kind]);
  }

  private injectAt(offsets: number[]): void {
    offsets.forEach((offset) => this.after(offset, () => this.inject('text')));
  }

  private probeVisible(): void {
    const episode = this.startEpisode('visible');
    if (!episode) return;
    this.endEpisode(episode);
    this.inject('text');
  }

  private runAutoSequence(): void {
    if (this.current) {
      this.addLog('episode still running');
      return;
    }
    simHide();
    this.injectAt([500, 2000]);
    this.after(3500, simShow);
  }

  private armRealRun(): void {
    this.armed = true;
    this.addLog('armed: next real tab switch injects 2 operator texts');
  }

  private collapse(): void {
    if (probeWidget().open) this.inspector.callApi('close');
    this.setTitle(this.pageTitle);
    this.episodes = this.current ? [this.current] : [];
    this.addLog('preset A: collapsed, title reset, results cleared');
  }

  // The reload also applies the hidden override before the bundle loads (START_HIDDEN_KEY, read at startup).
  private loadInBackground(): void {
    try {
      localStorage.setItem('spLiveChatOpened', 'true');
      sessionStorage.setItem(START_HIDDEN_KEY, '1');
    } catch {
      this.addLog('storage blocked');
      return;
    }
    location.reload();
  }

  private refresh(): void {
    const audio = !!window.audioRunning;
    this.audioRunning.set(audio);
    this.statusRows.set(this.readStatus(audio));
    this.verdicts.set(RULES.map((rule) => this.evaluate(rule)));
  }

  private readStatus(audio: boolean): StatusRow[] {
    const widget = probeWidget();
    const cur = this.current;
    const episode = cur ? `${cur.mode}, ${Math.round((Date.now() - cur.t0) / 1000)} s, messages ${count(cur)}` : 'none';
    const socket = this.hooks.widgetSocket?.readyState ?? -1;
    return [
      { label: 'document.title', value: quote(document.title) },
      { label: 'visibilityState (real)', value: realVisibilityState() },
      { label: 'Simulated hidden', value: isSimulated() ? 'ON' : 'off' },
      { label: 'Widget', value: widget.open ? 'open' : 'collapsed' },
      { label: 'Badge', value: widget.badge || '-' },
      { label: 'Input focused', value: widget.focused ? 'yes' : 'no' },
      { label: 'audioRunning', value: audio ? 'yes' : 'no: click the page once', state: audio ? 'pass' : 'fail' },
      { label: 'spSubscriberId', value: readStored(() => localStorage, 'spSubscriberId') },
      { label: 'spLiveChatOpened', value: readStored(() => localStorage, 'spLiveChatOpened') },
      { label: 'WebSocket', value: socket < 0 ? 'none' : ['connecting', 'open', 'closing', 'closed'][socket] },
      {
        label: 'Episode',
        value: episode + (this.armed ? ' (real run armed)' : '') + (this.pending() ? ` (${this.pending()})` : ''),
      },
    ];
  }

  private evaluate(rule: Rule): VerdictRow {
    const row = { id: rule.id, label: rule.label };
    if ('manual' in rule) {
      return { ...row, manual: true, state: (this.manualResults()[rule.id] as VerdictState) || 'WAIT', detail: 'manual' };
    }
    const finished = this.episodes.filter((episode) => episode.done && rule.pick(episode));
    const episode = finished[finished.length - 1];
    if (!episode) return { ...row, manual: false, state: 'WAIT', detail: rule.hint };
    const [passed, detail] = rule.check(episode);
    return { ...row, manual: false, state: passed === null ? 'WAIT' : passed ? 'PASS' : 'FAIL', detail };
  }
}
