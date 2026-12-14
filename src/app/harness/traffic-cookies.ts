/**
 * Site-side code for #78655: what a real site adds next to the widget embed so the
 * widget's sbjs_* traffic source cookies start only after cookie consent.
 */

export type CookieConsent = 'accepted' | 'rejected' | null;

export interface SbjsCookie {
  name: string;
  value: string;
}

// Not prefixed with "sp" so the "reset visitor" action keeps it.
const CONSENT_KEY = 'chatStage.cookieConsent';

export function sbjsCookies(): SbjsCookie[] {
  return document.cookie
    .split('; ')
    .filter((pair) => pair.startsWith('sbjs_'))
    .map((pair) => {
      const index = pair.indexOf('=');
      return { name: pair.slice(0, index), value: decodeURIComponent(pair.slice(index + 1)) };
    });
}

/** Reads one field of a sbjs cookie, e.g. `src` of sbjs_current or `pgs` of sbjs_session. */
export function sbjsField(cookieName: string, field: string): string | null {
  const cookie = sbjsCookies().find((item) => item.name === cookieName);
  const match = cookie && new RegExp(`(?:^|\\|\\|\\|)${field}=([^|]*)`).exec(cookie.value);
  return match ? match[1] : null;
}

// sourcebuster sets domain cookies on the host without "www.", so clear every form it may have used.
export function clearSbjsCookies(): void {
  const expired = '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  const domains = new Set([location.hostname, location.hostname.replace(/^www\./, '')]);
  sbjsCookies().forEach((cookie) => {
    document.cookie = cookie.name + expired;
    domains.forEach((domain) => (document.cookie = `${cookie.name}${expired}; domain=${domain}`));
  });
}

export function readConsent(): CookieConsent {
  const value = localStorage.getItem(CONSENT_KEY);
  return value === 'accepted' || value === 'rejected' ? value : null;
}

export function saveConsent(consent: CookieConsent): void {
  if (consent) localStorage.setItem(CONSENT_KEY, consent);
  else localStorage.removeItem(CONSENT_KEY);
}

/** Returns false when this widget build has no such method (or is not loaded yet). */
export function enableTrafficSourceCookies(): boolean {
  const enable = window.sp?.liveChat?.enableTrafficSourceCookies;
  if (!enable) return false;
  enable();
  return true;
}

/** Cookie state captured before the widget runs, to tell widget cookies from stale ones. */
export const cookieTimeline = {
  beforeLoad: sbjsCookies().map((cookie) => cookie.name),
  consentAtLoad: readConsent(),
  atLoad: null as string[] | null,
};

/** A visitor who accepted on an earlier page view (or before the widget loaded) gets cookies on load. */
export function installConsentBridge(): void {
  document.addEventListener('spLiveChatLoaded', () => {
    cookieTimeline.atLoad = sbjsCookies().map((cookie) => cookie.name);
    if (readConsent() === 'accepted') enableTrafficSourceCookies();
  });
}
