export type ColorScheme = 'auto' | 'light' | 'dark';

export interface HarnessSettings {
  loaderSrc: string;
  botId: string;
  isEmbedded: boolean;
  colorScheme: ColorScheme;
  autoOpen: boolean;
  initialHideButton: boolean;
  simulateMobile: boolean;
  blockSessionStorage: boolean;
  trafficSourceCookiesOff: boolean;
  consentRequired: boolean;
}

export const LOCAL_DEV_LOADER_SRC = 'http://localhost:8000/loader.js';

/** Local dev reads bot config from the stage backend, so it needs a bot that exists there. */
export const STAGE_BOT_ID = '691607822999db18700b52a0';

export const LOADER_PRESETS = [
  { label: 'Prod CDN', src: 'https://cdn.pulse.is/livechat/loader.js' },
  { label: 'Local dev (yarn dev, :8000)', src: LOCAL_DEV_LOADER_SRC },
];

// The widget mounts into the first match: a page can place its own target above the fallback in index.html.
export const EMBEDDING_TARGET = '.live-chat-target';

// Not prefixed with "sp" so the "reset visitor" action never wipes it.
const SETTINGS_KEY = 'chatStage.settings';

const DEFAULT_SETTINGS: HarnessSettings = {
  loaderSrc: LOADER_PRESETS[0].src,
  botId: '6799fd819ed45592f60a8dff',
  isEmbedded: false,
  colorScheme: 'dark',
  autoOpen: false,
  initialHideButton: false,
  simulateMobile: false,
  blockSessionStorage: false,
  trafficSourceCookiesOff: false,
  consentRequired: false,
};

export function loadSettings(): HarnessSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
    return { ...DEFAULT_SETTINGS, ...stored };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** The widget reads settings only at load, so every change needs a full reload. */
export function applySettingsAndReload(patch: Partial<HarnessSettings>): void {
  saveSettings(patch);
  location.reload();
}

/** Takes effect on the next page load. */
export function saveSettings(patch: Partial<HarnessSettings>): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...loadSettings(), ...patch }));
}
