import { Component, computed, inject, signal } from '@angular/core';
import {
  applySettingsAndReload,
  HarnessSettings,
  loadSettings,
  LOCAL_DEV_LOADER_SRC,
  saveSettings,
  STAGE_BOT_ID,
} from '../harness/harness-settings';
import { WidgetInspector } from '../harness/widget-inspector.service';
import { WidgetHooks } from '../harness/widget-hooks';
import { WidgetStatePanelComponent } from '../harness/widget-state-panel.component';
import { EventLogComponent } from '../harness/event-log.component';
import { MermaidDiagramComponent } from '../harness/mermaid-diagram.component';
import {
  CookieConsent,
  cookieTimeline,
  clearSbjsCookies,
  enableTrafficSourceCookies,
  readConsent,
  saveConsent,
  sbjsCookies,
  sbjsField,
} from '../harness/traffic-cookies';

type CheckState = 'pass' | 'fail' | 'wait';

interface Check {
  name: string;
  expected: string;
  state: CheckState;
  actual: string;
}

interface Outcome {
  state: CheckState;
  actual: string;
}

interface EnableCall {
  found: boolean;
  pgsBefore: string | null;
  pgsAfter: string | null;
}

interface LinkResult {
  error?: string;
  subscriberId?: string | null;
  errors?: string[];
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

const PAGE_PATH = '/traffic-cookies';
const UTM_FIRST_VISIT = 'stage78655';
const UTM_RETURNING = 'stage78655-returning';
const RENDER_GRACE_MS = 5000;
// Menu link handling is async (submitVariables); give it time before reading the result.
const LINK_SETTLE_MS = 2000;

const SCENARIO_BASE: Partial<HarnessSettings> = {
  autoOpen: false,
  initialHideButton: false,
  isEmbedded: false,
  simulateMobile: false,
};

const FLOW_DIAGRAM = `sequenceDiagram
  participant V as Visitor
  participant S as Site + cookie banner
  participant W as Widget
  S->>W: loader.js with data-traffic-source-cookies=false
  W-->>S: spLiveChatLoaded, no sbjs_* cookies
  V->>S: clicks Accept
  S->>W: sp.liveChat.enableTrafficSourceCookies()
  W-->>V: 7 sbjs_* cookies, utm from current URL
  Note over S,W: Next page view: consent is stored
  W-->>S: spLiveChatLoaded
  S->>W: enableTrafficSourceCookies() again`;

const SITE_CODE = `<script src="https://cdn.pulse.is/livechat/loader.js"
        data-live-chat-id="YOUR_BOT_ID"
        data-traffic-source-cookies="false" async></script>

<script>
  function startLiveChatTrafficCookies() {
    window.sp?.liveChat?.enableTrafficSourceCookies?.();
  }

  // 1. Visitor clicks Accept in the cookie banner (or your CMP accept callback)
  acceptButton.addEventListener('click', function () {
    saveConsent('accepted');
    startLiveChatTrafficCookies();
  });

  // 2. Consent stored on an earlier page view, or given before the widget loaded
  document.addEventListener('spLiveChatLoaded', function () {
    if (readConsent() === 'accepted') startLiveChatTrafficCookies();
  });
</script>`;

function wait(text: string): Outcome {
  return { state: 'wait', actual: text };
}

function verdict(ok: boolean, actual: string): Outcome {
  return { state: ok ? 'pass' : 'fail', actual };
}

function cookieSummary(names: string[]): string {
  return names.length ? `${names.length}: ${names.join(', ')}` : '0';
}

@Component({
  selector: 'app-traffic-cookies-page',
  standalone: true,
  imports: [WidgetStatePanelComponent, EventLogComponent, MermaidDiagramComponent],
  template: `
    <h1>#78655: traffic source cookies wait for cookie consent</h1>
    <p class="lead">
      With <code>data-traffic-source-cookies="false"</code> on the widget script, the widget sets no
      <code>sbjs_*</code> cookies. The cookie banner on this page plays the site: Accept calls
      <code>sp.liveChat.enableTrafficSourceCookies()</code>, and the widget then takes utm_* from the current URL.
    </p>
    <p class="muted">
      Branch <code>ft-78655-lc_traffic_source_cookies_option</code>: run <code>yarn dev</code> there and use Local dev.
    </p>

    @if (setupIssue(); as issue) {
      <div class="setup-issue" role="alert">
        <span>{{ issue }}</span>
        <button (click)="useLocalDev()">↻ Use Local dev + stage bot</button>
      </div>
    }

    <section class="card">
      <h3>Now <small>(refreshes every 1s)</small></h3>
      <table class="kv">
        <tr>
          <th>Embed attribute</th>
          <td>
            @if (settings.trafficSourceCookiesOff) {
              <code>data-traffic-source-cookies="false"</code> (opt-out)
            } @else {
              none (default: cookies at load)
            }
          </td>
        </tr>
        <tr><th>Cookie consent</th><td>{{ consent() ?? 'not answered' }}</td></tr>
        <tr><th>URL <code>utm_source</code></th><td><code>{{ urlUtm ?? '—' }}</code></td></tr>
        <tr><th><code>sbjs_*</code> cookies</th><td><code>{{ cookies().summary }}</code></td></tr>
        <tr><th><code>sbjs_current</code> src</th><td><code>{{ cookies().source ?? '—' }}</code></td></tr>
        <tr><th><code>sbjs_session</code> pgs</th><td><code>{{ cookies().pages ?? '—' }}</code></td></tr>
      </table>
    </section>

    <section class="card">
      <h3>Checks</h3>
      <table class="checks">
        <tr><th>Check</th><th>Expected</th><th>Actual</th><th>Verdict</th></tr>
        @for (check of checks(); track check.name) {
          <tr>
            <td>{{ check.name }}</td>
            <td>{{ check.expected }}</td>
            <td><code>{{ check.actual }}</code></td>
            <td [class]="'verdict is-' + check.state">{{ check.state.toUpperCase() }}</td>
          </tr>
        }
      </table>
    </section>

    <section class="card">
      <h3>How to test</h3>
      <p class="muted">Run the steps in order and watch the checks after each click. ↻ buttons reload the page.</p>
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
      <h3>How a site controls it</h3>
      <app-mermaid-diagram [definition]="flowDiagram" />
      <pre class="code">{{ siteCode }}</pre>
      <ul class="muted">
        <li>The guarded call does nothing before the widget loads. The <code>spLiveChatLoaded</code> listener covers that case.</li>
        <li>Calling it again, or without the attribute, is a no-op.</li>
        <li>Withdrawn consent does not delete <code>sbjs_*</code> cookies. The site must delete them itself.</li>
        <li>A message sent before Accept goes without utm_*. A later Accept does not resend it.</li>
      </ul>
    </section>

    <div class="columns">
      <app-widget-state-panel />
      <app-event-log />
    </div>

    @if (consent() === null) {
      <aside class="consent-banner" role="dialog" aria-label="Cookie consent">
        <b>This site uses cookies</b>
        <span class="muted">Traffic source cookies help us know where you came from.</span>
        <div class="actions">
          <button (click)="accept()">Accept</button>
          <button class="secondary" (click)="reject()">Reject</button>
        </div>
      </aside>
    } @else {
      <aside class="consent-chip">
        Cookie consent: <b>{{ consent() }}</b>
        <button class="link" (click)="forgetConsent()">change</button>
      </aside>
    }
  `,
  styles: `
    .lead { max-width: 75ch; font-size: 15px; }
    .lead code { word-break: normal; }
    .setup-issue {
      display: flex; gap: 12px; align-items: center; justify-content: space-between;
      margin: 16px 0; padding: 10px 14px; border-radius: 8px; background: var(--warn-bg);
    }
    .setup-issue button { flex: none; }
    .verdict { font-weight: 700; letter-spacing: 0.04em; }
    .verdict.is-pass { color: var(--pass); }
    .verdict.is-fail { color: var(--fail); }
    .verdict.is-wait { color: var(--muted); }
    .steps td { padding: 10px 8px; }
    .num { width: 24px; color: var(--muted); font-weight: 600; }
    .step-title { font-weight: 600; }
    .step-actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0 2px; }
    .act { padding: 4px 10px; font-size: 13px; }
    .act.api { border-color: var(--border); background: var(--bg); color: var(--text); font-family: ui-monospace, monospace; }
    .act.reload { background: transparent; color: var(--accent); }
    .code {
      margin: 12px 0; padding: 12px; overflow-x: auto; border: 1px solid var(--border); border-radius: 6px;
      background: var(--bg); font: 12px/1.5 ui-monospace, monospace;
    }
    /* Bottom centre: the widget launcher can sit in either bottom corner, depending on bot settings. */
    .consent-banner, .consent-chip {
      position: fixed; left: 50%; bottom: 16px; z-index: 2; width: max-content; max-width: min(360px, calc(100vw - 32px));
      transform: translateX(-50%);
      padding: 12px 16px; border: 1px solid var(--accent); border-radius: 8px; background: var(--surface);
      box-shadow: 0 8px 24px rgb(0 0 0 / 40%);
    }
    .consent-banner { display: flex; flex-direction: column; gap: 4px; }
    .consent-chip { padding: 6px 12px; border-color: var(--border); }
    button:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
  `,
})
export class TrafficCookiesPageComponent {
  readonly inspector = inject(WidgetInspector);
  private readonly hooks = inject(WidgetHooks);

  readonly settings = loadSettings();
  readonly urlUtm = new URLSearchParams(location.search).get('utm_source');
  readonly flowDiagram = FLOW_DIAGRAM;
  readonly siteCode = SITE_CODE;

  readonly consent = signal<CookieConsent>(readConsent());
  private readonly enableCalls = signal<EnableCall[]>([]);
  private readonly linkResult = signal<LinkResult | null>(null);

  // Cookies are not reactive: re-read them on every inspector tick.
  readonly cookies = computed(() => {
    this.inspector.snapshot();
    this.consent();
    this.enableCalls();
    const names = sbjsCookies().map((cookie) => cookie.name);
    return {
      names,
      summary: cookieSummary(names),
      source: sbjsField('sbjs_current', 'src'),
      pages: sbjsField('sbjs_session', 'pgs'),
    };
  });

  readonly setupIssue = computed(() => {
    const rendered = this.inspector.snapshot().isLoaded;
    if (this.settings.loaderSrc !== LOCAL_DEV_LOADER_SRC || this.settings.botId !== STAGE_BOT_ID) {
      return 'This feature is only in the branch build. Use Local dev with the stage bot (its menu has a Telegram link).';
    }
    if (!rendered && performance.now() > RENDER_GRACE_MS) {
      return 'Widget did not render. Run yarn dev in onlinechats_client on the ft-78655 branch: it serves the widget on :8000.';
    }
    return null;
  });

  readonly checks = computed<Check[]>(() => {
    const cookies = this.cookies();
    const gate = this.gate();
    const check = (name: string, expected: string, evaluate: () => Outcome): Check => ({
      name,
      expected,
      ...(gate ?? evaluate()),
    });

    const common = [
      check('Chat renders', 'widget panel on the page', () =>
        verdict(this.inspector.snapshot().visible.rendered, this.inspector.snapshot().visible.rendered ? 'rendered' : 'missing'),
      ),
      check('enable() is available', 'function in both modes', () => {
        const type = typeof window.sp?.liveChat?.enableTrafficSourceCookies;
        return verdict(type === 'function', type);
      }),
      check('Repeat enable() keeps the page counter', 'sbjs_session pgs unchanged', () => this.repeatOutcome()),
    ];

    if (!this.settings.trafficSourceCookiesOff) {
      return [
        check('Default embed sets cookies at load', `sbjs_current at load, src=${this.urlUtm}`, () => {
          const atLoad = cookieTimeline.atLoad;
          if (!atLoad) return wait('spLiveChatLoaded has not fired yet.');
          return verdict(
            atLoad.includes('sbjs_current') && cookies.source === this.urlUtm,
            `at load ${cookieSummary(atLoad)}; src=${cookies.source}`,
          );
        }),
        ...common,
      ];
    }

    if (cookieTimeline.consentAtLoad === 'accepted') {
      return [
        check('Stored consent starts cookies on load', `src=${this.urlUtm} without a click`, () =>
          verdict(cookies.source === this.urlUtm, `${cookies.summary}; src=${cookies.source}`),
        ),
        ...common,
      ];
    }

    return [
      check('No sbjs_* before consent', '0 cookies until Accept', () => {
        if (this.consent() === 'accepted') {
          const atLoad = cookieTimeline.atLoad ?? [];
          return verdict(atLoad.length === 0, `at load ${cookieSummary(atLoad)}`);
        }
        return verdict(cookies.names.length === 0, cookies.summary);
      }),
      check('Menu link works before consent', 'subscriber id set, no widget error', () => this.linkOutcome()),
      check('Accept starts sbjs_*', `sbjs_current src=${this.urlUtm}`, () => {
        if (this.consent() !== 'accepted') return wait('Click Accept in the cookie banner.');
        return verdict(cookies.source === this.urlUtm, `${cookies.summary}; src=${cookies.source}`);
      }),
      ...common,
    ];
  });

  private readonly defaultStart = this.startAction('Start default embed', false, null, UTM_FIRST_VISIT);
  private readonly optOutStart = this.startAction('Start opt-out embed', true, null, UTM_FIRST_VISIT);
  private readonly acceptAction: StepAction = { label: 'Accept', reloads: false, run: () => this.accept() };
  private readonly repeatAction: StepAction = {
    label: 'enableTrafficSourceCookies()',
    reloads: false,
    run: () => this.callEnable(),
  };

  readonly steps: Step[] = [
    {
      title: 'Default embed sets cookies at load',
      actions: [this.defaultStart, this.repeatAction],
      expect: '7 sbjs_* at load with src=stage78655. enable() exists; calling it keeps pgs.',
    },
    {
      title: 'Opt-out embed: no cookies before consent',
      actions: [this.optOutStart],
      expect: '0 sbjs_*. Cookie banner shown. Chat works.',
    },
    {
      title: 'Menu link works before consent',
      actions: [{ label: 'Click Telegram menu link', reloads: false, run: () => this.clickMenuLink() }],
      hint: 'Opens the chat and clicks the menu bot_url link; the messenger tab is blocked.',
      expect: 'Subscriber id created, no error in the event log. Still 0 sbjs_*.',
    },
    {
      title: 'Reject keeps cookies off',
      actions: [{ label: 'Reject', reloads: false, run: () => this.reject() }, { label: 'change', reloads: false, run: () => this.forgetConsent() }],
      expect: 'Still 0 sbjs_*. "change" brings the banner back.',
    },
    {
      title: 'Accept starts cookies',
      actions: [this.acceptAction],
      expect: '7 sbjs_* with src=stage78655 (taken from this URL).',
    },
    {
      title: 'Site calls enable() again',
      actions: [this.repeatAction],
      expect: 'No-op: sbjs_session pgs unchanged.',
    },
    {
      title: 'Returning visitor with stored consent',
      actions: [this.startAction('Start returning visitor', true, 'accepted', UTM_RETURNING)],
      hint: 'Clears sbjs_* and the visitor, keeps consent, opens the page with a new utm_source.',
      expect: 'No banner. Cookies start on load by themselves: src=stage78655-returning.',
    },
  ];

  accept(): void {
    this.setConsent('accepted');
    const found = enableTrafficSourceCookies();
    this.hooks.log(found ? 'Banner Accept: called enableTrafficSourceCookies()' : 'Banner Accept: method missing in this build');
  }

  reject(): void {
    this.setConsent('rejected');
    this.hooks.log('Banner Reject: no call to the widget');
  }

  forgetConsent(): void {
    this.setConsent(null);
    this.hooks.log('Consent cleared. Existing sbjs_* cookies stay until the site deletes them.');
  }

  useLocalDev(): void {
    applySettingsAndReload({ loaderSrc: LOCAL_DEV_LOADER_SRC, botId: STAGE_BOT_ID });
  }

  private setConsent(consent: CookieConsent): void {
    saveConsent(consent);
    this.consent.set(consent);
  }

  private callEnable(): void {
    const pgsBefore = sbjsField('sbjs_session', 'pgs');
    const found = enableTrafficSourceCookies();
    const pgsAfter = sbjsField('sbjs_session', 'pgs');
    this.enableCalls.update((calls) => [...calls, { found, pgsBefore, pgsAfter }]);
    this.hooks.log(found ? `Called enableTrafficSourceCookies(): pgs ${pgsBefore} -> ${pgsAfter}` : 'enableTrafficSourceCookies() missing');
  }

  private gate(): Outcome | null {
    if (this.setupIssue()) return wait('Fix the setup warning first.');
    if (!this.inspector.snapshot().isLoaded) return wait('Widget has not rendered yet.');
    if (!this.urlUtm) return wait('No utm_source in the URL: start a scenario.');
    if (cookieTimeline.beforeLoad.length) return wait('sbjs_* existed before the widget loaded: start a scenario.');
    return null;
  }

  private repeatOutcome(): Outcome {
    const call = this.enableCalls().at(-1);
    if (!call) return wait('Click enableTrafficSourceCookies() once cookies exist.');
    if (!call.found) return verdict(false, 'method missing');
    if (call.pgsBefore === null) return wait('No sbjs_session yet: Accept first.');
    return verdict(call.pgsBefore === call.pgsAfter, `pgs ${call.pgsBefore} -> ${call.pgsAfter}`);
  }

  private linkOutcome(): Outcome {
    const result = this.linkResult();
    if (!result) return wait('Click "Click Telegram menu link" before Accept.');
    if (result.error) return verdict(false, result.error);
    const errors = result.errors ?? [];
    return verdict(
      !!result.subscriberId && errors.length === 0,
      `subscriber ${result.subscriberId ? 'set' : 'missing'}${errors.length ? '; ' + errors.join(' | ') : ''}`,
    );
  }

  private clickMenuLink(): void {
    const root = document.querySelector('sp-live-chat')?.shadowRoot;
    if (!root) return this.linkResult.set({ error: 'widget not mounted' });
    if (localStorage.getItem('spSubscriberId')) return this.linkResult.set({ error: 'visitor exists: start opt-out embed' });
    if (this.consent() === 'accepted') return this.linkResult.set({ error: 'already accepted: start opt-out embed' });

    this.inspector.callApi('open');
    setTimeout(() => {
      const link = root.querySelector<HTMLAnchorElement>('a.btn.bot_url');
      if (!link) return this.linkResult.set({ error: 'no bot_url link in the widget menu (bot config)' });

      // Let the widget handle the click, but do not open the messenger tab.
      root.addEventListener('click', (event) => event.preventDefault(), { capture: true, once: true });
      const errorsBefore = this.hooks.errors().length;
      link.click();
      this.hooks.log(`Clicked menu link ${link.getAttribute('href')}`);

      setTimeout(() => {
        this.linkResult.set({
          subscriberId: localStorage.getItem('spSubscriberId'),
          errors: this.hooks.errors().slice(errorsBefore),
        });
      }, LINK_SETTLE_MS);
    }, 800);
  }

  private startAction(label: string, optOut: boolean, consent: CookieConsent, utm: string): StepAction {
    return {
      label,
      reloads: true,
      run: () => {
        saveSettings({ ...SCENARIO_BASE, trafficSourceCookiesOff: optOut });
        saveConsent(consent);
        clearSbjsCookies();
        history.replaceState(null, '', `${PAGE_PATH}?utm_source=${utm}`);
        this.inspector.resetVisitor();
      },
    };
  }
}
