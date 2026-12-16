/**
 * Site-side code for #78655 storage consent: with data-consent-required="true" the widget
 * stores nothing (except the chat id once the visitor writes) until sp.liveChat.grantConsent().
 */
import { readConsent, sbjsCookies } from './traffic-cookies';

export interface StorageState {
  local: string[];
  session: string[];
  cookies: number;
  chatOpen: boolean;
}

export interface GrantCall {
  found: boolean;
  counterBefore: string | null;
  counterAfter: string | null;
}

// Widget state keys only: the harness keeps its own settings under "chatStage.*".
function isWidgetKey(key: string): boolean {
  return key.startsWith('spLiveChat') || key === 'spSubscriberId' || key === 'spToastClosed';
}

function keysIn(area: () => Storage): string[] {
  try {
    return Object.keys(area()).filter(isWidgetKey);
  } catch {
    return [];
  }
}

export function widgetRoot(): ShadowRoot | null {
  return document.querySelector('sp-live-chat')?.shadowRoot ?? null;
}

export function storageState(): StorageState {
  return {
    local: keysIn(() => localStorage),
    session: keysIn(() => sessionStorage),
    cookies: sbjsCookies().length,
    chatOpen: !!widgetRoot()?.querySelector('.widget-panel.widget-open'),
  };
}

export function describeState(state: StorageState): string {
  const local = state.local.length ? state.local.join(', ') : 'nothing';
  const session = state.session.length ? state.session.join(', ') : 'nothing';
  return `localStorage: ${local}; sessionStorage: ${session}; ${state.cookies} tracking cookies`;
}

/** Returns false when this widget build has no such method (or is not loaded yet). */
export function grantConsent(): boolean {
  const grant = window.sp?.liveChat?.grantConsent;
  if (!grant) return false;
  grant();
  return true;
}

// The widget opens the chat (autoOpen, earlier state) only after its bot config arrives.
const SETTLE_MS = 2500;

/** Storage captured before the widget runs and once it settles, to tell widget writes from stale ones. */
export const storageTimeline = {
  keysBeforeLoad: [...keysIn(() => localStorage), ...keysIn(() => sessionStorage)],
  grantAtLoad: null as boolean | null,
  settled: null as StorageState | null,
};

/**
 * Records the settled storage state. With data-consent-required, a visitor who accepted on an
 * earlier page view gets the grant as soon as the widget loads.
 */
export function installStorageConsentBridge(consentRequired: boolean): void {
  document.addEventListener('spLiveChatLoaded', () => {
    if (consentRequired && readConsent() === 'accepted') storageTimeline.grantAtLoad = grantConsent();
    setTimeout(() => (storageTimeline.settled = storageState()), SETTLE_MS);
  });
}

/** Clears widget keys; the caller reloads. Blurs the chat input first: the widget saves the draft on blur. */
export function clearWidgetStorage(): void {
  (widgetRoot()?.activeElement as HTMLElement | null)?.blur();
  keysIn(() => localStorage).forEach((key) => localStorage.removeItem(key));
  keysIn(() => sessionStorage).forEach((key) => sessionStorage.removeItem(key));
}
