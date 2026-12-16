import { Component, computed, inject, signal } from '@angular/core';
import { HarnessSettings, loadSettings, saveSettings } from '../harness/harness-settings';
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

type ScenarioId = 'no-banner' | 'banner' | 'returning';
type ResultState = 'pass' | 'fail' | 'wait' | 'idle';
type StepId = 'start-no-banner' | 'call-no-banner' | 'start-banner' | 'menu-link' | 'reject' | 'accept' | 'call-again' | 'start-returning';

interface StepResult {
  state: ResultState;
  text: string;
}

interface Step {
  id: StepId;
  num: number;
  action: string;
  reloads: boolean;
  run: () => void;
  expect: string;
}

interface Scenario {
  id: ScenarioId;
  title: string;
  about: string;
  steps: Step[];
}

interface EnableCall {
  found: boolean;
  counterBefore: string | null;
  counterAfter: string | null;
}

interface LinkResult {
  noLink?: boolean;
  error?: string;
  visitorCreated?: boolean;
  errors?: string[];
}

const PAGE_PATH = '/traffic-cookies';
// Each Start opens the page with its own utm_source, so the result shows which visit the cookies came from.
const SOURCE_FIRST_VISIT = 'first-visit';
const SOURCE_RETURNING = 'return-visit';
// Menu link handling is async (it posts contact variables); give it time before reading the result.
const LINK_SETTLE_MS = 2000;

const SCENARIO_BASE: Partial<HarnessSettings> = {
  autoOpen: false,
  initialHideButton: false,
  isEmbedded: false,
  simulateMobile: false,
  consentRequired: false,
};

const FLOW_DIAGRAM = `sequenceDiagram
  participant V as Visitor
  participant S as Site + cookie banner
  participant W as Widget
  S->>W: loader.js with data-traffic-source-cookies=false
  W-->>S: spLiveChatLoaded, no tracking cookies
  V->>S: clicks Accept
  S->>W: sp.liveChat.enableTrafficSourceCookies()
  W-->>V: 7 tracking cookies, source from current URL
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

function result(state: ResultState, text: string): StepResult {
  return { state, text };
}

function check(ok: boolean, passText: string, failText: string): StepResult {
  return ok ? result('pass', passText) : result('fail', failText);
}

function cookieCount(count: number): string {
  return count === 1 ? '1 tracking cookie' : `${count} tracking cookies`;
}

@Component({
  selector: 'app-traffic-cookies-page',
  standalone: true,
  imports: [WidgetStatePanelComponent, EventLogComponent, MermaidDiagramComponent],
  template: `
    <h1>#78655: traffic source cookies wait for cookie consent</h1>
    <p class="lead">
      The widget remembers where a visitor came from (utm_*, referrer) in 7 <b>tracking cookies</b>
      (<code>sbjs_*</code>). A site with a cookie banner adds <code>data-traffic-source-cookies="false"</code> to the
      widget script: the widget then sets no tracking cookies until the banner's Accept calls
      <code>sp.liveChat.enableTrafficSourceCookies()</code>.
    </p>

    <div class="now" role="status">
      <span><b>Scenario</b> {{ currentScenarioTitle }}</span>
      <span><b>Consent</b> {{ consentLabel() }}</span>
      <span><b>Tracking cookies</b> {{ cookies().count }}</span>
      <span><b>Traffic source</b> {{ cookies().source ?? '—' }}</span>
    </div>

    @for (scenario of scenarios; track scenario.id) {
      <section class="card scenario" [class.is-current]="scenario.id === currentScenario">
        <h3>
          {{ scenario.title }}
          @if (scenario.id === currentScenario) {
            <span class="tag">running</span>
          }
        </h3>
        <p class="muted">{{ scenario.about }}</p>
        <table class="steps">
          <tr><th></th><th>Do</th><th>Expect</th><th>Result</th></tr>
          @for (step of scenario.steps; track step.id) {
            <tr>
              <td class="num">{{ step.num }}</td>
              <td>
                <button [class]="step.reloads ? 'act reload' : 'act api'" (click)="step.run()">
                  {{ step.reloads ? '↻ ' : '' }}{{ step.action }}
                </button>
              </td>
              <td>{{ step.expect }}</td>
              <td [class]="'res is-' + results()[step.id].state">
                <b>{{ badge(results()[step.id].state) }}</b>
                <span>{{ results()[step.id].text }}</span>
              </td>
            </tr>
          }
        </table>
      </section>
    }

    <section class="card">
      <h3>How a site controls it</h3>
      <app-mermaid-diagram [definition]="flowDiagram" />
      <pre class="code">{{ siteCode }}</pre>
      <ul class="muted">
        <li>The guarded call does nothing before the widget loads. The <code>spLiveChatLoaded</code> listener covers that case.</li>
        <li>Calling it again, or without the attribute, changes nothing.</li>
        <li>Withdrawn consent does not delete the tracking cookies. The site must delete them itself.</li>
        <li>A message sent before Accept goes without utm_*. A later Accept does not resend it.</li>
      </ul>
    </section>

    <section class="card">
      <h3>Tracking cookies now</h3>
      <table class="kv">
        <tr><th>Cookies (<code>sbjs_*</code>)</th><td><code>{{ cookies().names.join(', ') || 'none' }}</code></td></tr>
        <tr><th>Traffic source (<code>src</code> in <code>sbjs_current</code>)</th><td><code>{{ cookies().source ?? '—' }}</code></td></tr>
        <tr><th>Page-view counter (<code>pgs</code> in <code>sbjs_session</code>)</th><td><code>{{ cookies().counter ?? '—' }}</code></td></tr>
        <tr><th>Embed attribute</th><td><code>{{ settings.trafficSourceCookiesOff ? 'data-traffic-source-cookies="false"' : 'none' }}</code></td></tr>
      </table>
    </section>

    <div class="columns">
      <app-widget-state-panel />
      <app-event-log />
    </div>

    @if (currentScenario !== 'no-banner') {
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
    }
  `,
  styles: `
    .lead { max-width: 75ch; font-size: 15px; }
    .lead code { word-break: normal; }
    .now {
      position: sticky; top: 50px; z-index: 1; display: flex; flex-wrap: wrap; gap: 4px 24px;
      margin: 16px 0; padding: 10px 14px; border: 1px solid var(--border); border-radius: 8px;
      background: var(--surface); box-shadow: 0 -16px 0 var(--bg);
    }
    .now b { margin-right: 6px; color: var(--muted); font-weight: 600; }
    .scenario.is-current { border-color: var(--accent); }
    .tag {
      margin-left: 8px; padding: 1px 8px; border-radius: 10px; background: var(--accent);
      color: #fff; font-size: 11px; font-weight: 600; vertical-align: middle;
    }
    .steps td { padding: 10px 8px; }
    .steps th:nth-child(3), .steps td:nth-child(3) { width: 38%; }
    .steps th:nth-child(4), .steps td:nth-child(4) { width: 30%; }
    .num { width: 24px; color: var(--muted); font-weight: 600; }
    .act { padding: 4px 10px; font-size: 13px; }
    .act.api { border-color: var(--border); background: var(--bg); color: var(--text); font-family: ui-monospace, monospace; }
    .act.reload { background: transparent; color: var(--accent); }
    .res b { display: inline-block; min-width: 44px; letter-spacing: 0.04em; }
    .res.is-pass b { color: var(--pass); }
    .res.is-fail b { color: var(--fail); }
    .res.is-wait b, .res.is-idle { color: var(--muted); }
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
  readonly urlSource = new URLSearchParams(location.search).get('utm_source');
  readonly flowDiagram = FLOW_DIAGRAM;
  readonly siteCode = SITE_CODE;

  readonly currentScenario: ScenarioId = !this.settings.trafficSourceCookiesOff
    ? 'no-banner'
    : cookieTimeline.consentAtLoad === 'accepted'
      ? 'returning'
      : 'banner';

  readonly consent = signal<CookieConsent>(readConsent());
  private readonly done = signal<Set<StepId>>(new Set());
  private readonly enableCalls = signal<EnableCall[]>([]);
  private readonly linkResult = signal<LinkResult | null>(null);
  private readonly cookiesAfterReject = signal<number | null>(null);

  // Cookies are not reactive: re-read them on every inspector tick and after each action.
  readonly cookies = computed(() => {
    this.inspector.snapshot();
    this.consent();
    this.enableCalls();
    const names = sbjsCookies().map((cookie) => cookie.name);
    return {
      names,
      count: names.length,
      source: sbjsField('sbjs_current', 'src'),
      counter: sbjsField('sbjs_session', 'pgs'),
    };
  });

  readonly consentLabel = computed(() =>
    this.currentScenario === 'no-banner' ? 'no banner on this site' : (this.consent() ?? 'not answered yet'),
  );

  readonly scenarios: Scenario[] = [
    {
      id: 'no-banner',
      title: 'Site without a cookie banner',
      about: 'Default embed, no attribute. The widget behaves as before #78655.',
      steps: [
        {
          id: 'start-no-banner',
          num: 1,
          action: 'Start',
          reloads: true,
          run: () => this.start(false, null, SOURCE_FIRST_VISIT),
          expect: `The widget sets its 7 tracking cookies right away. Traffic source: "${SOURCE_FIRST_VISIT}" (utm_source in this page's URL).`,
        },
        {
          id: 'call-no-banner',
          num: 2,
          action: 'Call enableTrafficSourceCookies()',
          reloads: false,
          run: () => this.callEnable('call-no-banner'),
          expect: 'Nothing changes: the cookies are already on. The site can call it on every page without harm.',
        },
      ],
    },
    {
      id: 'banner',
      title: 'Site with a cookie banner',
      about: 'Embed with data-traffic-source-cookies="false". The banner at the bottom plays the site.',
      steps: [
        {
          id: 'start-banner',
          num: 3,
          action: 'Start',
          reloads: true,
          run: () => this.start(true, null, SOURCE_FIRST_VISIT),
          expect: 'No tracking cookies. The cookie banner appears. The chat works.',
        },
        {
          id: 'menu-link',
          num: 4,
          action: 'Click messenger menu link',
          reloads: false,
          run: () => this.clickMenuLink(),
          expect: 'The link works before consent: the widget creates the visitor, no error. Still no tracking cookies.',
        },
        {
          id: 'reject',
          num: 5,
          action: 'Reject',
          reloads: false,
          run: () => this.reject(),
          expect: 'Still no tracking cookies.',
        },
        {
          id: 'accept',
          num: 6,
          action: 'Accept',
          reloads: false,
          run: () => this.accept(),
          expect: `The widget sets its 7 tracking cookies. Traffic source: "${SOURCE_FIRST_VISIT}".`,
        },
        {
          id: 'call-again',
          num: 7,
          action: 'Call it again',
          reloads: false,
          run: () => this.callEnable('call-again'),
          expect: 'Nothing changes: cookies stay, the page view is not counted twice.',
        },
      ],
    },
    {
      id: 'returning',
      title: 'Returning visitor who accepted earlier',
      about: 'Consent is stored. The site calls the method again on spLiveChatLoaded.',
      steps: [
        {
          id: 'start-returning',
          num: 8,
          action: 'Start',
          reloads: true,
          run: () => this.start(true, 'accepted', SOURCE_RETURNING),
          expect: `No banner. Tracking cookies start by themselves on load. Traffic source: "${SOURCE_RETURNING}".`,
        },
      ],
    },
  ];

  readonly currentScenarioTitle = this.scenarios.find((scenario) => scenario.id === this.currentScenario)!.title;

  readonly results = computed<Record<StepId, StepResult>>(() => {
    const cookies = this.cookies();
    this.done();
    this.linkResult();
    this.cookiesAfterReject();
    return {
      'start-no-banner': this.forScenario('no-banner', () => this.startNoBannerResult(cookies.source)),
      'call-no-banner': this.forScenario('no-banner', () => this.repeatCallResult('call-no-banner')),
      'start-banner': this.forScenario('banner', () => this.startBannerResult()),
      'menu-link': this.forScenario('banner', () => this.menuLinkResult()),
      reject: this.forScenario('banner', () => this.rejectResult()),
      accept: this.forScenario('banner', () => this.acceptResult(cookies.count, cookies.source)),
      'call-again': this.forScenario('banner', () => this.repeatCallResult('call-again')),
      'start-returning': this.forScenario('returning', () => this.returningResult(cookies.count, cookies.source)),
    };
  });

  badge(state: ResultState): string {
    return state === 'idle' ? '—' : state.toUpperCase();
  }

  accept(): void {
    this.setConsent('accepted');
    this.markDone('accept');
    const found = enableTrafficSourceCookies();
    this.hooks.log(found ? 'Banner Accept: called enableTrafficSourceCookies()' : 'Banner Accept: method missing in this build');
  }

  reject(): void {
    this.setConsent('rejected');
    this.markDone('reject');
    this.hooks.log('Banner Reject: no call to the widget');
    setTimeout(() => this.cookiesAfterReject.set(sbjsCookies().length), 500);
  }

  forgetConsent(): void {
    this.setConsent(null);
    this.hooks.log('Consent cleared. Existing tracking cookies stay until the site deletes them.');
  }

  private forScenario(scenario: ScenarioId, evaluate: () => StepResult): StepResult {
    if (scenario !== this.currentScenario) return result('idle', 'Click Start in this block.');
    if (!this.inspector.snapshot().isLoaded) return result('wait', 'Widget is loading…');
    if (this.urlSource === null || cookieTimeline.beforeLoad.length) {
      return result('wait', 'Old cookies from an earlier visit: click Start.');
    }
    return evaluate();
  }

  private startNoBannerResult(source: string | null): StepResult {
    const atLoad = cookieTimeline.atLoad;
    if (!atLoad) return result('wait', 'Widget is loading…');
    return check(
      atLoad.includes('sbjs_current') && source === this.urlSource,
      `${cookieCount(atLoad.length)} at load, source ${source}.`,
      `${cookieCount(atLoad.length)} at load, source ${source ?? 'none'}.`,
    );
  }

  private startBannerResult(): StepResult {
    const atLoad = cookieTimeline.atLoad;
    if (!atLoad) return result('wait', 'Widget is loading…');
    const rendered = this.inspector.snapshot().visible.rendered;
    return check(
      atLoad.length === 0 && rendered,
      'No tracking cookies at load, chat rendered.',
      `${cookieCount(atLoad.length)} at load${rendered ? '' : ', chat not rendered'}.`,
    );
  }

  private menuLinkResult(): StepResult {
    const link = this.linkResult();
    if (!link) return result('wait', 'Click the button before Accept.');
    if (link.noLink) return result('wait', 'This bot has no messenger link in its menu.');
    if (link.error) return result('fail', link.error);
    const errors = link.errors ?? [];
    if (errors.length) return result('fail', errors.join(' | '));
    return check(!!link.visitorCreated, 'Visitor created, no error.', 'No visitor created.');
  }

  private rejectResult(): StepResult {
    if (!this.isDone('reject')) return result('wait', 'Click Reject.');
    const count = this.cookiesAfterReject();
    if (count === null) return result('wait', 'Checking…');
    return check(count === 0, 'Still no tracking cookies.', `${cookieCount(count)} after Reject.`);
  }

  private acceptResult(count: number, source: string | null): StepResult {
    if (this.consent() !== 'accepted') return result('wait', 'Click Accept.');
    return check(
      source === this.urlSource,
      `${cookieCount(count)}, source ${source}.`,
      `${cookieCount(count)}, source ${source ?? 'none'}.`,
    );
  }

  private repeatCallResult(step: StepId): StepResult {
    if (!this.isDone(step)) return result('wait', 'Click the button.');
    const call = this.enableCalls().at(-1)!;
    if (!call.found) return result('fail', 'enableTrafficSourceCookies() does not exist in this widget build.');
    if (call.counterBefore === null) return result('wait', 'No tracking cookies yet: do the step before first.');
    return check(
      call.counterBefore === call.counterAfter,
      'Nothing changed.',
      `The widget started again: page view counted twice (${call.counterBefore} → ${call.counterAfter}).`,
    );
  }

  private returningResult(count: number, source: string | null): StepResult {
    return check(
      source === this.urlSource,
      `No banner, ${cookieCount(count)}, source ${source}.`,
      `${cookieCount(count)}, source ${source ?? 'none'}.`,
    );
  }

  private setConsent(consent: CookieConsent): void {
    saveConsent(consent);
    this.consent.set(consent);
  }

  private markDone(step: StepId): void {
    this.done.update((done) => new Set(done).add(step));
  }

  private isDone(step: StepId): boolean {
    return this.done().has(step);
  }

  private callEnable(step: StepId): void {
    const counterBefore = sbjsField('sbjs_session', 'pgs');
    const found = enableTrafficSourceCookies();
    const counterAfter = sbjsField('sbjs_session', 'pgs');
    this.enableCalls.update((calls) => [...calls, { found, counterBefore, counterAfter }]);
    this.markDone(step);
    this.hooks.log(
      found ? `Called enableTrafficSourceCookies(): page-view counter ${counterBefore} → ${counterAfter}` : 'enableTrafficSourceCookies() missing',
    );
  }

  private clickMenuLink(): void {
    const root = document.querySelector('sp-live-chat')?.shadowRoot;
    if (!root) return this.linkResult.set({ error: 'Widget is not on the page.' });
    if (localStorage.getItem('spSubscriberId')) return this.linkResult.set({ error: 'Visitor already exists: click Start again.' });
    if (this.consent() === 'accepted') return this.linkResult.set({ error: 'Already accepted: click Start again.' });

    this.inspector.callApi('open');
    setTimeout(() => {
      const link = root.querySelector<HTMLAnchorElement>('a.btn.bot_url');
      if (!link) return this.linkResult.set({ noLink: true });

      // Let the widget handle the click, but do not open the messenger tab.
      root.addEventListener('click', (event) => event.preventDefault(), { capture: true, once: true });
      const errorsBefore = this.hooks.errors().length;
      link.click();
      this.hooks.log(`Clicked menu link ${link.getAttribute('href')}`);

      setTimeout(() => {
        this.linkResult.set({
          visitorCreated: !!localStorage.getItem('spSubscriberId'),
          errors: this.hooks.errors().slice(errorsBefore),
        });
      }, LINK_SETTLE_MS);
    }, 800);
  }

  private start(optOut: boolean, consent: CookieConsent, source: string): void {
    saveSettings({ ...SCENARIO_BASE, trafficSourceCookiesOff: optOut });
    saveConsent(consent);
    clearSbjsCookies();
    history.replaceState(null, '', `${PAGE_PATH}?utm_source=${source}`);
    this.inspector.resetVisitor();
  }
}
