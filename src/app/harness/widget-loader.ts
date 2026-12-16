import { EMBEDDING_TARGET, HarnessSettings } from './harness-settings';
import { installConsentBridge } from './traffic-cookies';
import { installStorageConsentBridge } from './storage-consent';

declare global {
  interface Window {
    sp?: {
      liveChat?: {
        config(options: Record<string, unknown>): void;
        open?(): void;
        close?(): void;
        toggle?(): void;
        enableTrafficSourceCookies?(): void;
        grantConsent?(): void;
      };
    };
    oSpP?: Record<string, string>;
  }
}

export function loadWidget(settings: HarnessSettings): void {
  installStorageConsentBridge(settings.consentRequired);
  // The new widget build aliases enableTrafficSourceCookies() to grantConsent(): one grant path per embed.
  if (!settings.consentRequired) installConsentBridge();

  document.addEventListener('spLiveChatLoaded', () => {
    window.sp?.liveChat?.config({
      primaryColor: '#f3038a',
      colorScheme: settings.colorScheme,
      chatPosition: { bottom: '20px' },
      language: 'en',
      autoOpen: settings.autoOpen,
      initialHideButton: settings.initialHideButton,
    });
  });

  window.oSpP = {
    phone: '+380991112233',
    email: 'username@example.com',
    name: 'Olga',
    city: 'Odessa',
  };

  const script = document.createElement('script');
  script.src = settings.loaderSrc;
  script.async = true;
  script.dataset['liveChatId'] = settings.botId;
  script.dataset['isEmbedded'] = String(settings.isEmbedded);
  if (settings.isEmbedded) script.dataset['embeddingTarget'] = EMBEDDING_TARGET;
  if (settings.trafficSourceCookiesOff) script.dataset['trafficSourceCookies'] = 'false';
  if (settings.consentRequired) script.dataset['consentRequired'] = 'true';

  document.body.appendChild(script);
}
