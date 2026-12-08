import { Component, computed, inject } from '@angular/core';
import { applySettingsAndReload, HarnessSettings, loadSettings, saveSettings } from '../harness/harness-settings';
import { WidgetInspector, WidgetVisibility } from '../harness/widget-inspector.service';
import { WidgetStatePanelComponent } from '../harness/widget-state-panel.component';
import { EventLogComponent } from '../harness/event-log.component';
import { MermaidDiagramComponent } from '../harness/mermaid-diagram.component';

type SwitchKey = 'initialHideButton' | 'autoOpen' | 'simulateMobile' | 'isEmbedded';

interface RuleInput {
  option: boolean;
  floating: boolean;
  wasOpened: boolean;
  hasDialog: boolean;
}

interface RulePath {
  nodes: string[];
  edges: number[];
  hidden: boolean;
}

interface Verdict {
  state: 'pass' | 'fail' | 'wait';
  expected: string;
  text: string;
}

interface StepAction {
  label: string;
  reloads: boolean;
  run: () => void;
}

interface Step {
  title: string;
  actions: StepAction[];
  hint?: string;
  expect: string;
}

// Mirrors isLauncherHidden in onlinechats_client src/App.svelte. Edge order matters: linkStyle uses the index.
const RULE_DIAGRAM = `flowchart LR
  A{"initialHideButton?"} -->|no| S["Show launcher<br/>(old behavior)"]
  A -->|yes| B{"Floating mode?"}
  B -->|"no, embedded"| S
  B -->|yes| C{"wasOpened?<br/>spLiveChatWasOpened"}
  C -->|yes| S
  C -->|no| D{"hasDialog?<br/>messages, unread<br/>or subscriber id"}
  D -->|yes| S
  D -->|no| H["Hide launcher<br/>FAB, toasts, counter"]`;

const RULE_GATES = [
  { node: 'A', continues: (input: RuleInput) => input.option, exitEdge: 0, nextEdge: 1 },
  { node: 'B', continues: (input: RuleInput) => input.floating, exitEdge: 2, nextEdge: 3 },
  { node: 'C', continues: (input: RuleInput) => !input.wasOpened, exitEdge: 4, nextEdge: 5 },
  { node: 'D', continues: (input: RuleInput) => !input.hasDialog, exitEdge: 6, nextEdge: 7 },
];

const SCENARIO_BASE: Partial<HarnessSettings> = {
  initialHideButton: true,
  autoOpen: false,
  simulateMobile: false,
  isEmbedded: false,
};

function rulePath(input: RuleInput): RulePath {
  const nodes: string[] = [];
  const edges: number[] = [];
  for (const gate of RULE_GATES) {
    nodes.push(gate.node);
    if (!gate.continues(input)) {
      edges.push(gate.exitEdge);
      return { nodes: [...nodes, 'S'], edges, hidden: false };
    }
    edges.push(gate.nextEdge);
  }
  return { nodes: [...nodes, 'H'], edges, hidden: true };
}

function highlightedDiagram(path: RulePath): string {
  return [
    RULE_DIAGRAM,
    '  classDef active fill:#f3038a,stroke:#fff,color:#fff',
    `  class ${path.nodes.join(',')} active`,
    `  linkStyle ${path.edges.join(',')} stroke:#f3038a,stroke-width:3px`,
  ].join('\n');
}

function launcherVerdict(input: RuleInput, expectHidden: boolean, visible: WidgetVisibility): Verdict {
  if (!visible.rendered) {
    return {
      state: 'wait',
      expected: 'widget on the page',
      text: 'Widget did not render. Local dev reads bot config from stage: set a stage bot ID on Setup, e.g. 691607822999db18700b52a0.',
    };
  }
  if (!input.floating) {
    return { state: 'pass', expected: 'embedded chat, option ignored', text: 'Embedded chat rendered.' };
  }
  if (visible.chatWindow) {
    return {
      state: 'wait',
      expected: expectHidden ? 'launcher hidden' : 'floating button visible',
      text: 'Chat is open, so the floating button is hidden anyway. Close the chat to check.',
    };
  }
  if (!expectHidden) {
    return visible.fab
      ? { state: 'pass', expected: 'floating button visible', text: 'Floating button is visible.' }
      : { state: 'fail', expected: 'floating button visible', text: 'Floating button is hidden.' };
  }
  const leaked = [
    visible.fab && 'floating button',
    visible.toast && 'toast',
    visible.unreadCounter && 'unread counter',
  ].filter(Boolean);
  return leaked.length
    ? { state: 'fail', expected: 'launcher hidden', text: `Visible: ${leaked.join(', ')}.` }
    : { state: 'pass', expected: 'launcher hidden', text: 'No floating button, toast or counter.' };
}

@Component({
  selector: 'app-hide-button-page',
  standalone: true,
  imports: [WidgetStatePanelComponent, EventLogComponent, MermaidDiagramComponent],
  template: `
    <h1>#76891: hide floating button until first open</h1>
    <p class="lead">
      With <code>initialHideButton: true</code> the widget hides its launcher (floating button, toasts, unread counter)
      until the visitor opens the chat once. The site opens the chat with its own button through
      <code>sp.liveChat.open()</code>.
    </p>
    <p class="muted">Branch <code>ft-76891-lc-widget-option-hide-floating-button</code></p>

    <div [class]="'result is-' + verdict().state" role="status">
      <span class="badge">{{ verdict().state === 'wait' ? 'WAIT' : verdict().state.toUpperCase() }}</span>
      <span>Expected: <b>{{ verdict().expected }}</b>. {{ verdict().text }}</span>
    </div>

    <section class="card">
      <h3>How to test</h3>
      <p class="muted">Run the steps in order and watch the bar above after each click. ↻ buttons reload the page.</p>
      <table class="steps">
        <tr><th></th><th>Do</th><th>Expect</th></tr>
        @for (step of steps; track step.title; let i = $index) {
          <tr>
            <td class="num">{{ i + 1 }}</td>
            <td>
              <div class="step-title">{{ step.title }}</div>
              <div class="step-actions">
                @for (action of step.actions; track $index) {
                  <button [class]="action.reloads ? 'act reload' : 'act api'" (click)="action.run()">
                    {{ action.reloads ? '↻ ' : '' }}{{ action.label }}
                  </button>
                }
              </div>
              @if (step.hint) {
                <div class="muted">{{ step.hint }}</div>
              }
            </td>
            <td>{{ step.expect }}</td>
          </tr>
        }
      </table>
    </section>

    <section class="card">
      <h3>Current settings <small>(a switch reloads the page)</small></h3>
      <div class="switches">
        @for (item of switches; track item.key) {
          <button class="switch" role="switch" [attr.aria-checked]="settings[item.key]" (click)="flip(item.key)">
            <span class="track"></span>
            <span>{{ item.label }} <small><code>{{ item.key }}</code></small></span>
          </button>
        }
      </div>
    </section>

    <section class="card">
      <h3>Why: the rule the widget runs</h3>
      <p class="muted">Pink is the path for the current settings and storage.</p>
      <app-mermaid-diagram [definition]="diagram()" />
      <table class="kv">
        <tr><th>initialHideButton</th><td>{{ input().option ? 'ON' : 'off' }}</td></tr>
        <tr><th>Floating mode</th><td>{{ input().floating ? 'yes' : 'no, embedded' }}</td></tr>
        <tr><th>wasOpened (<code>spLiveChatWasOpened</code>)</th><td>{{ input().wasOpened ? 'yes' : 'no' }}</td></tr>
        <tr>
          <th>hasDialog</th>
          <td>{{ input().hasDialog ? 'yes' : 'no' }} <small>(proxy: <code>spSubscriberId</code> is set)</small></td>
        </tr>
      </table>
    </section>

    <div class="columns">
      <app-widget-state-panel />
      <app-event-log />
    </div>
  `,
  styles: `
    .lead { max-width: 75ch; font-size: 15px; }
    .lead code { word-break: normal; }
    .result {
      position: sticky; top: 50px; z-index: 1; box-shadow: 0 -16px 0 var(--bg); display: flex; gap: 12px; align-items: center;
      margin: 16px 0; padding: 10px 14px; border: 1px solid var(--border); border-left-width: 6px;
      border-radius: 8px; background: var(--surface);
    }
    .result.is-pass { border-left-color: var(--pass); }
    .result.is-fail { border-left-color: var(--fail); }
    .badge { min-width: 52px; font-weight: 700; letter-spacing: 0.04em; }
    .is-pass .badge { color: var(--pass); }
    .is-fail .badge { color: var(--fail); }
    .is-wait .badge { color: var(--muted); }
    .steps td { padding: 10px 8px; }
    .num { width: 24px; color: var(--muted); font-weight: 600; }
    .step-title { font-weight: 600; }
    .step-actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0 2px; }
    .act { padding: 4px 10px; font-size: 13px; }
    .act.api { border-color: var(--border); background: var(--bg); color: var(--text); font-family: ui-monospace, monospace; }
    .act.reload { background: transparent; color: var(--accent); }
    .switches { display: flex; flex-wrap: wrap; gap: 8px 24px; }
    .switch {
      display: flex; gap: 10px; align-items: center; padding: 4px 0;
      border: none; background: none; color: var(--text);
    }
    .track {
      position: relative; flex: none; width: 34px; height: 20px; border-radius: 10px; background: var(--border);
    }
    .track::after {
      content: ''; position: absolute; top: 3px; left: 3px; width: 14px; height: 14px;
      border-radius: 50%; background: var(--muted);
    }
    .switch[aria-checked='true'] .track { background: var(--accent); }
    .switch[aria-checked='true'] .track::after { left: 17px; background: #fff; }
    button:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
  `,
})
export class HideButtonPageComponent {
  readonly inspector = inject(WidgetInspector);
  readonly settings = loadSettings();

  readonly visible = computed(() => this.inspector.snapshot().visible);
  readonly input = computed<RuleInput>(() => {
    const storage = this.inspector.snapshot().storage;
    return {
      option: this.settings.initialHideButton,
      floating: !this.settings.isEmbedded,
      wasOpened: storage['local.spLiveChatWasOpened'] === 'true',
      hasDialog: !['—', 'blocked'].includes(storage['local.spSubscriberId']),
    };
  });
  readonly path = computed(() => rulePath(this.input()));
  readonly diagram = computed(() => highlightedDiagram(this.path()));
  readonly verdict = computed(() => launcherVerdict(this.input(), this.path().hidden, this.visible()));

  readonly switches: { key: SwitchKey; label: string }[] = [
    { key: 'initialHideButton', label: 'Hide launcher until first open' },
    { key: 'autoOpen', label: 'Auto open' },
    { key: 'simulateMobile', label: 'Mobile user agent' },
    { key: 'isEmbedded', label: 'Embedded mode' },
  ];

  private readonly open = this.apiAction('open');
  private readonly close = this.apiAction('close');
  private readonly toggle = this.apiAction('toggle');
  private readonly newVisitor = this.startAction('Start as new visitor', {});

  readonly steps: Step[] = [
    {
      title: 'New visitor sees no launcher',
      actions: [this.newVisitor],
      expect: 'No floating button, toast or counter.',
    },
    { title: 'Site opens the chat', actions: [this.open], expect: 'Chat window opens.' },
    {
      title: 'Launcher appears after first open',
      actions: [this.close, { label: 'Reload', reloads: true, run: () => location.reload() }],
      expect: 'Floating button visible, also after reload.',
    },
    {
      title: 'toggle() counts as open',
      actions: [this.newVisitor, this.toggle, this.toggle],
      expect: 'Hidden at start. Floating button visible after the second toggle().',
    },
    {
      title: 'Returning visitor with a dialog',
      actions: [
        this.open,
        this.close,
        {
          label: 'Forget first open',
          reloads: true,
          run: () => {
            this.inspector.removeStorageItem('local', 'spLiveChatWasOpened');
            location.reload();
          },
        },
      ],
      hint: 'Send a message in the chat before close().',
      expect: 'Floating button visible at once: the visitor has a subscriber id.',
    },
    {
      title: 'Auto open still works',
      actions: [this.startAction('Start with auto open', { autoOpen: true })],
      expect: 'Chat opens by itself. Close it: floating button visible.',
    },
    {
      title: 'Mobile visitor',
      actions: [this.startAction('Start as mobile visitor', { simulateMobile: true }), this.open, this.close],
      expect: 'Hidden at start. open() works. Floating button visible after close().',
    },
    {
      title: 'Embedded mode ignores the option',
      actions: [this.startAction('Start embedded', { isEmbedded: true })],
      expect: 'Chat renders inside the page, as before.',
    },
    {
      title: 'Option off keeps old behavior',
      actions: [this.startAction('Start with option off', { initialHideButton: false })],
      expect: 'Floating button visible at once.',
    },
  ];

  flip(key: SwitchKey): void {
    applySettingsAndReload({ [key]: !this.settings[key] });
  }

  private apiAction(method: 'open' | 'close' | 'toggle'): StepAction {
    return { label: `${method}()`, reloads: false, run: () => this.inspector.callApi(method) };
  }

  private startAction(label: string, patch: Partial<HarnessSettings>): StepAction {
    return {
      label,
      reloads: true,
      run: () => {
        saveSettings({ ...SCENARIO_BASE, ...patch });
        this.inspector.resetVisitor();
      },
    };
  }
}
