import { Component, computed, inject, signal } from '@angular/core';
import { HarnessSettings, loadSettings, saveSettings } from '../harness/harness-settings';
import { WidgetInspector } from '../harness/widget-inspector.service';
import { WidgetHooks } from '../harness/widget-hooks';
import { WidgetStatePanelComponent } from '../harness/widget-state-panel.component';
import { EventLogComponent } from '../harness/event-log.component';
import {
  CookieConsent,
  cookieTimeline,
  clearSbjsCookies,
  readConsent,
  saveConsent,
  sbjsCookies,
  sbjsField,
} from '../harness/traffic-cookies';
import {
  GrantCall,
  StorageState,
  clearWidgetStorage,
  describeState,
  grantConsent,
  storageState,
  storageTimeline,
  widgetRoot,
} from '../harness/storage-consent';

type ScenarioId = 'no-banner' | 'banner' | 'auto-open' | 'returning';
type ResultState = 'pass' | 'fail' | 'wait' | 'idle';
type StepId =
  | 'start-no-banner'
  | 'draft-no-banner'
  | 'call-no-banner'
  | 'start-banner'
  | 'draft-banner'
  | 'menu-link'
  | 'reject'
  | 'accept'
  | 'call-again'
  | 'start-auto-open'
  | 'start-returning';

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

interface DraftResult {
  error?: string;
  noInput?: boolean;
  state?: StorageState;
  draft?: string | null;
}

interface LinkResult {
  noLink?: boolean;
  error?: string;
  subscriberId?: string | null;
  otherKeys?: string[];
  errors?: string[];
}

interface GrantResult extends GrantCall {
  step: StepId;
  after: StorageState;
  draft: string | null;
  source: string | null;
}

const PAGE_PATH = '/storage-consent';
const SOURCE_FIRST_VISIT = 'first-visit';
const SOURCE_RETURNING = 'return-visit';
const DRAFT = 'consent test draft';
const STATE_KEYS = ['spLiveChatOpened', 'spLiveChatWasOpened', 'spLiveChatCachedMessage'];
// What a visitor keeps from an earlier visit with consent: "chat was opened" and "greeting closed".
const RETURNING_KEYS = ['spLiveChatWasOpened', 'spToastClosed'];
const OPEN_SETTLE_MS = 1200;
// Menu link handling is async (it posts contact variables); give it time before reading the result.
const LINK_SETTLE_MS = 2000;

const SCENARIO_BASE: Partial<HarnessSettings> = {
  autoOpen: false,
  initialHideButton: false,
  isEmbedded: false,
  simulateMobile: false,
  blockSessionStorage: false,
  trafficSourceCookiesOff: false,
  consentRequired: false,
};

const SITE_CODE = `<script src="https://cdn.pulse.is/livechat/loader.js"
        data-live-chat-id="YOUR_BOT_ID"
        data-consent-required="true" async></script>

<script>
  // 1. Visitor clicks Accept in the cookie banner (or your CMP accept callback)
  acceptButton.addEventListener('click', function () {
    saveConsent('accepted');
    window.sp?.liveChat?.grantConsent?.();
  });

  // 2. Consent stored on an earlier page view, or given before the widget loaded
  document.addEventListener('spLiveChatLoaded', function () {
    if (readConsent() === 'accepted') window.sp.liveChat.grantConsent?.();
  });
</script>`;

function result(state: ResultState, text: string): StepResult {
  return { state, text };
}

function check(ok: boolean, passText: string, failText: string): StepResult {
  return ok ? result('pass', passText) : result('fail', failText);
}

const MISSING_GRANT = 'grantConsent() does not exist in this widget build (not released yet?).';

@Component({
  selector: 'app-storage-consent-page',
  standalone: true,
  imports: [WidgetStatePanelComponent, EventLogComponent],
  template: `
    <h1>#78655: widget stores nothing until cookie consent</h1>
    <p class="lead">
      A site with a cookie banner adds <code>data-consent-required="true"</code> to the widget script. Until the
      banner's Accept calls <code>sp.liveChat.grantConsent()</code>, the widget sets no <b>tracking cookies</b>
      (<code>sbjs_*</code>) and keeps its state (open window, unsent draft, closed greeting) in page memory. Only the
      chat id <code>spSubscriberId</code> is saved, once the visitor writes or clicks a messenger link.
    </p>

    <div class="now" role="status">
      <span><b>Scenario</b> {{ currentScenarioTitle }}</span>
      <span><b>Consent</b> {{ consentLabel() }}</span>
      <span><b>Tracking cookies</b> {{ live().cookies }}</span>
      <span><b>Widget keys</b> {{ live().keys }}</span>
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
      <pre class="code">{{ siteCode }}</pre>
      <ul class="muted">
        <li>The attribute is on when present and not <code>"false"</code>. The old <code>data-traffic-source-cookies="false"</code> and <code>enableTrafficSourceCookies()</code> work as aliases.</li>
        <li>Without consent, the open window and draft are lost on the next page, and <code>autoOpen</code> does not fire.</li>
        <li>State saved under an earlier consent is used only after <code>grantConsent()</code> on the current page.</li>
        <li>There is no revoke call: on withdrawal the site deletes <code>sbjs_*</code> cookies and <code>sp*</code> widget keys itself.</li>
      </ul>
    </section>

    <section class="card">
      <h3>Widget storage now</h3>
      <table class="kv">
        <tr><th>localStorage</th><td><code>{{ live().state.local.join(', ') || 'nothing' }}</code></td></tr>
        <tr><th>sessionStorage</th><td><code>{{ live().state.session.join(', ') || 'nothing' }}</code></td></tr>
        <tr><th>Cookies (<code>sbjs_*</code>)</th><td><code>{{ live().cookieNames || 'none' }}</code></td></tr>
        <tr><th>Traffic source (<code>src</code> in <code>sbjs_current</code>)</th><td><code>{{ live().source ?? '—' }}</code></td></tr>
        <tr><th>Embed attribute</th><td><code>{{ settings.consentRequired ? 'data-consent-required="true"' : 'none' }}</code></td></tr>
      </table>
    </section>

    <div class="columns">
      <app-widget-state-panel />
      <app-event-log />
    </div>

    @if (settings.consentRequired) {
      @if (consent() === null) {
        <aside class="consent-banner" role="dialog" aria-label="Cookie consent">
          <b>This site uses cookies</b>
          <span class="muted">The chat remembers your conversation and where you came from.</span>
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
export class StorageConsentPageComponent {
  readonly inspector = inject(WidgetInspector);
  private readonly hooks = inject(WidgetHooks);

  readonly settings = loadSettings();
  readonly urlSource = new URLSearchParams(location.search).get('utm_source');
  readonly siteCode = SITE_CODE;

  readonly currentScenario: ScenarioId = !this.settings.consentRequired
    ? 'no-banner'
    : this.settings.autoOpen
      ? 'auto-open'
      : cookieTimeline.consentAtLoad === 'accepted'
        ? 'returning'
        : 'banner';

  readonly consent = signal<CookieConsent>(readConsent());
  private readonly done = signal<Set<StepId>>(new Set());
  private readonly draftResult = signal<DraftResult | null>(null);
  private readonly linkResult = signal<LinkResult | null>(null);
  private readonly grantResults = signal<GrantResult[]>([]);
  private readonly stateAfterReject = signal<StorageState | null>(null);

  // Storage and cookies are not reactive: re-read them on every inspector tick and after each action.
  readonly live = computed(() => {
    this.inspector.snapshot();
    this.consent();
    this.grantResults();
    this.draftResult();
    const state = storageState();
    const names = sbjsCookies().map((cookie) => cookie.name);
    return {
      state,
      cookies: names.length,
      cookieNames: names.join(', '),
      source: sbjsField('sbjs_current', 'src'),
      keys: state.local.length + state.session.length,
    };
  });

  readonly consentLabel = computed(() =>
    this.settings.consentRequired ? (this.consent() ?? 'not answered yet') : 'no banner on this site',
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
          run: () => this.start({}, null, SOURCE_FIRST_VISIT),
          expect: `Tracking cookies right away. Traffic source: "${SOURCE_FIRST_VISIT}". The chat works.`,
        },
        {
          id: 'draft-no-banner',
          num: 2,
          action: 'Open chat + type a draft',
          reloads: false,
          run: () => this.openAndDraft(),
          expect: 'The widget saves its state at once: open window, "was opened" and the draft are in localStorage.',
        },
        {
          id: 'call-no-banner',
          num: 3,
          action: 'Call grantConsent()',
          reloads: false,
          run: () => this.callGrant('call-no-banner'),
          expect: 'Nothing changes. The site can call it on every page without harm.',
        },
      ],
    },
    {
      id: 'banner',
      title: 'Site with a cookie banner',
      about: 'Embed with data-consent-required="true". The banner at the bottom plays the site. Do the steps in order.',
      steps: [
        {
          id: 'start-banner',
          num: 4,
          action: 'Start',
          reloads: true,
          run: () => this.start({ consentRequired: true }, null, SOURCE_FIRST_VISIT),
          expect: 'No tracking cookies, nothing in storage. The cookie banner appears. The chat works.',
        },
        {
          id: 'draft-banner',
          num: 5,
          action: 'Open chat + type a draft',
          reloads: false,
          run: () => this.openAndDraft(),
          expect: 'The chat opens and keeps the draft, but nothing goes to localStorage or sessionStorage.',
        },
        {
          id: 'menu-link',
          num: 6,
          action: 'Click messenger menu link',
          reloads: false,
          run: () => this.clickMenuLink(),
          expect: 'The link works before consent. Only the chat id spSubscriberId is saved, no error.',
        },
        {
          id: 'reject',
          num: 7,
          action: 'Reject',
          reloads: false,
          run: () => this.reject(),
          expect: 'Nothing new is stored. No tracking cookies.',
        },
        {
          id: 'accept',
          num: 8,
          action: 'Accept',
          reloads: false,
          run: () => this.accept(),
          expect: `The widget saves its state from memory (was opened, draft, open window) and sets tracking cookies. Traffic source: "${SOURCE_FIRST_VISIT}".`,
        },
        {
          id: 'call-again',
          num: 9,
          action: 'Call it again',
          reloads: false,
          run: () => this.callGrant('call-again'),
          expect: 'Nothing changes: the page view is not counted twice.',
        },
      ],
    },
    {
      id: 'auto-open',
      title: 'Site with a cookie banner and autoOpen',
      about: 'Embed with data-consent-required="true" and autoOpen: true. The visitor has not answered the banner.',
      steps: [
        {
          id: 'start-auto-open',
          num: 10,
          action: 'Start',
          reloads: true,
          run: () => this.start({ consentRequired: true, autoOpen: true }, null, SOURCE_FIRST_VISIT),
          expect: 'The chat does not open by itself (no storage to show it once per session). Nothing stored, no tracking cookies.',
        },
      ],
    },
    {
      id: 'returning',
      title: 'Returning visitor who accepted earlier',
      about:
        'Consent is stored. On the earlier visit the visitor opened the chat and closed the greeting. initialHideButton: true hides the launcher until the first open.',
      steps: [
        {
          id: 'start-returning',
          num: 11,
          action: 'Start',
          reloads: true,
          run: () =>
            this.start({ consentRequired: true, initialHideButton: true }, 'accepted', SOURCE_RETURNING, RETURNING_KEYS),
          expect: `No banner. The site grants on spLiveChatLoaded. The floating button shows (the chat was opened before). Earlier keys stay. Traffic source: "${SOURCE_RETURNING}".`,
        },
      ],
    },
  ];

  readonly currentScenarioTitle = this.scenarios.find((scenario) => scenario.id === this.currentScenario)!.title;

  readonly results = computed<Record<StepId, StepResult>>(() => {
    const live = this.live();
    this.done();
    this.linkResult();
    this.stateAfterReject();
    return {
      'start-no-banner': this.forScenario('no-banner', () => this.startNoBannerResult(live.source)),
      'draft-no-banner': this.forScenario('no-banner', () => this.draftSavedResult()),
      'call-no-banner': this.forScenario('no-banner', () => this.repeatGrantResult('call-no-banner')),
      'start-banner': this.forScenario('banner', () => this.startBannerResult()),
      'draft-banner': this.forScenario('banner', () => this.draftInMemoryResult()),
      'menu-link': this.forScenario('banner', () => this.menuLinkResult()),
      reject: this.forScenario('banner', () => this.rejectResult()),
      accept: this.forScenario('banner', () => this.acceptResult()),
      'call-again': this.forScenario('banner', () => this.repeatGrantResult('call-again')),
      'start-auto-open': this.forScenario('auto-open', () => this.autoOpenResult()),
      'start-returning': this.forScenario('returning', () => this.returningResult(live.source)),
    };
  });

  badge(state: ResultState): string {
    return state === 'idle' ? '—' : state.toUpperCase();
  }

  accept(): void {
    this.setConsent('accepted');
    this.markDone('accept');
    const call = this.recordGrant('accept');
    this.hooks.log(call.found ? 'Banner Accept: called grantConsent()' : 'Banner Accept: grantConsent() missing in this build');
  }

  reject(): void {
    this.setConsent('rejected');
    this.markDone('reject');
    this.hooks.log('Banner Reject: no call to the widget');
    setTimeout(() => this.stateAfterReject.set(storageState()), 500);
  }

  forgetConsent(): void {
    this.setConsent(null);
    this.hooks.log('Consent cleared. Stored keys and tracking cookies stay until the site deletes them.');
  }

  private forScenario(scenario: ScenarioId, evaluate: () => StepResult): StepResult {
    if (scenario !== this.currentScenario) return result('idle', 'Click Start in this block.');
    if (!this.inspector.snapshot().isLoaded) return result('wait', 'Widget is loading…');
    if (this.urlSource === null || cookieTimeline.beforeLoad.length || !this.hasExpectedKeysBeforeLoad()) {
      return result('wait', 'Old data from an earlier visit: click Start.');
    }
    return evaluate();
  }

  private hasExpectedKeysBeforeLoad(): boolean {
    const expected = this.currentScenario === 'returning' ? RETURNING_KEYS : [];
    return [...storageTimeline.keysBeforeLoad].sort().join() === [...expected].sort().join();
  }

  private settled(): StorageState | null {
    return storageTimeline.settled;
  }

  private startNoBannerResult(source: string | null): StepResult {
    const settled = this.settled();
    if (!settled) return result('wait', 'Widget is loading…');
    return check(
      settled.cookies > 0 && source === this.urlSource && this.inspector.snapshot().visible.rendered,
      `${settled.cookies} tracking cookies at load, source ${source}, chat rendered.`,
      `${settled.cookies} tracking cookies at load, source ${source ?? 'none'}.`,
    );
  }

  private draftSavedResult(): StepResult {
    const draft = this.draftResult();
    const pending = this.draftPending(draft);
    if (pending) return pending;
    const state = draft!.state!;
    const saved = STATE_KEYS.every((key) => state.local.includes(key)) && draft!.draft === DRAFT;
    return check(state.chatOpen && saved, describeState(state), describeState(state));
  }

  private startBannerResult(): StepResult {
    const settled = this.settled();
    if (!settled) return result('wait', 'Widget is loading…');
    const rendered = this.inspector.snapshot().visible.rendered;
    const empty = !settled.cookies && !settled.local.length && !settled.session.length;
    return check(empty && rendered, 'Nothing stored, no tracking cookies, chat rendered.', describeState(settled));
  }

  private draftInMemoryResult(): StepResult {
    const draft = this.draftResult();
    const pending = this.draftPending(draft);
    if (pending) return pending;
    const state = draft!.state!;
    const empty = !state.cookies && !state.local.length && !state.session.length;
    if (!state.chatOpen) return result('fail', 'The chat did not open.');
    return check(empty, 'Chat open with the draft, nothing stored.', describeState(state));
  }

  private draftPending(draft: DraftResult | null): StepResult | null {
    if (!draft) return result('wait', 'Click the button.');
    if (draft.error) return result('fail', draft.error);
    if (draft.noInput) return result('wait', 'This bot shows no text input in the chat.');
    return null;
  }

  private menuLinkResult(): StepResult {
    const link = this.linkResult();
    if (!link) return result('wait', 'Click the button before Accept.');
    if (link.noLink) return result('wait', 'This bot has no messenger link in its menu.');
    if (link.error) return result('fail', link.error);
    const errors = link.errors ?? [];
    if (errors.length) return result('fail', errors.join(' | '));
    const otherKeys = link.otherKeys ?? [];
    if (otherKeys.length) return result('fail', `Also stored before consent: ${otherKeys.join(', ')}.`);
    return check(!!link.subscriberId, 'Only spSubscriberId saved, no error.', 'No spSubscriberId saved.');
  }

  private rejectResult(): StepResult {
    if (!this.isDone('reject')) return result('wait', 'Click Reject.');
    const state = this.stateAfterReject();
    if (!state) return result('wait', 'Checking…');
    const onlyChatId = state.local.every((key) => key === 'spSubscriberId') && !state.session.length;
    return check(onlyChatId && !state.cookies, 'Nothing new stored, no tracking cookies.', describeState(state));
  }

  private acceptResult(): StepResult {
    const call = this.grantResults().find((item) => item.step === 'accept');
    if (!call) return result('wait', 'Click Accept.');
    if (!call.found) return result('fail', MISSING_GRANT);
    const draft = this.draftResult();
    if (!draft?.state) return result('wait', 'Do step 5 before Accept: click Start again.');

    const after = call.after;
    const openKeyMatches = after.local.includes('spLiveChatOpened') === after.chatOpen;
    const ok =
      after.local.includes('spLiveChatWasOpened') && call.draft === DRAFT && openKeyMatches && call.source === this.urlSource;
    return check(ok, `State saved, source ${call.source}. ${describeState(after)}`, `Source ${call.source ?? 'none'}. ${describeState(after)}`);
  }

  private repeatGrantResult(step: StepId): StepResult {
    const call = this.grantResults().find((item) => item.step === step);
    if (!call) return result('wait', 'Click the button.');
    if (!call.found) return result('fail', MISSING_GRANT);
    if (call.counterBefore === null) return result('wait', 'No tracking cookies yet: do the steps before first.');
    return check(
      call.counterBefore === call.counterAfter,
      'Nothing changed.',
      `The widget started again: page view counted twice (${call.counterBefore} → ${call.counterAfter}).`,
    );
  }

  private autoOpenResult(): StepResult {
    const settled = this.settled();
    if (!settled) return result('wait', 'Widget is loading…');
    if (settled.chatOpen) return result('fail', `The chat opened by itself. ${describeState(settled)}`);
    const empty = !settled.cookies && !settled.local.length && !settled.session.length;
    return check(empty, 'Chat stayed closed, nothing stored.', describeState(settled));
  }

  private returningResult(source: string | null): StepResult {
    const grant = storageTimeline.grantAtLoad;
    if (grant === null) return result('wait', 'Widget is loading…');
    if (!grant) return result('fail', MISSING_GRANT);
    const settled = this.settled();
    if (!settled) return result('wait', 'Widget is loading…');

    const fab = this.inspector.snapshot().visible.fab;
    const keysKept = RETURNING_KEYS.every((key) => settled.local.includes(key));
    if (!fab) return result('fail', 'Floating button hidden: the earlier "was opened" state is ignored after grant.');
    return check(
      keysKept && source === this.urlSource,
      `Floating button shown, earlier keys kept, source ${source}.`,
      `Source ${source ?? 'none'}. ${describeState(settled)}`,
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

  private callGrant(step: StepId): void {
    const call = this.recordGrant(step);
    this.hooks.log(
      call.found ? `Called grantConsent(): page-view counter ${call.counterBefore} → ${call.counterAfter}` : 'grantConsent() missing',
    );
  }

  private recordGrant(step: StepId): GrantResult {
    const counterBefore = sbjsField('sbjs_session', 'pgs');
    const found = grantConsent();
    const call: GrantResult = {
      step,
      found,
      counterBefore,
      counterAfter: sbjsField('sbjs_session', 'pgs'),
      after: storageState(),
      draft: localStorage.getItem('spLiveChatCachedMessage'),
      source: sbjsField('sbjs_current', 'src'),
    };
    this.grantResults.update((calls) => [...calls, call]);
    this.markDone(step);
    return call;
  }

  private consentGivenError(): string | null {
    if (this.currentScenario !== 'banner') return null;
    return this.consent() === 'accepted' ? 'Already accepted: click Start again.' : null;
  }

  private openAndDraft(): void {
    const root = widgetRoot();
    if (!root) return this.draftResult.set({ error: 'Widget is not on the page.' });
    const consentError = this.consentGivenError();
    if (consentError) return this.draftResult.set({ error: consentError });

    this.inspector.callApi('open');
    setTimeout(() => {
      const input = root.querySelector<HTMLTextAreaElement>('#chat_input');
      if (!input) return this.draftResult.set({ noInput: true });

      input.value = DRAFT;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      // The widget caches the draft when the input loses focus.
      input.dispatchEvent(new Event('blur'));
      this.hooks.log(`Typed draft "${DRAFT}" into the chat input`);

      setTimeout(
        () => this.draftResult.set({ state: storageState(), draft: localStorage.getItem('spLiveChatCachedMessage') }),
        300,
      );
    }, OPEN_SETTLE_MS);
  }

  private clickMenuLink(): void {
    const root = widgetRoot();
    if (!root) return this.linkResult.set({ error: 'Widget is not on the page.' });
    if (localStorage.getItem('spSubscriberId')) return this.linkResult.set({ error: 'Visitor already exists: click Start again.' });
    const consentError = this.consentGivenError();
    if (consentError) return this.linkResult.set({ error: consentError });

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
        const state = storageState();
        this.linkResult.set({
          subscriberId: localStorage.getItem('spSubscriberId'),
          otherKeys: [...state.local, ...state.session].filter((key) => key !== 'spSubscriberId'),
          errors: this.hooks.errors().slice(errorsBefore),
        });
      }, LINK_SETTLE_MS);
    }, 800);
  }

  private start(patch: Partial<HarnessSettings>, consent: CookieConsent, source: string, seedKeys: string[] = []): void {
    saveSettings({ ...SCENARIO_BASE, ...patch });
    saveConsent(consent);
    clearSbjsCookies();
    clearWidgetStorage();
    seedKeys.forEach((key) => localStorage.setItem(key, 'true'));
    history.replaceState(null, '', `${PAGE_PATH}?utm_source=${source}`);
    location.reload();
  }
}
