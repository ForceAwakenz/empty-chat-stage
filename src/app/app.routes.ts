import { Routes } from '@angular/router';
import { SetupPageComponent } from './pages/setup-page.component';
import { AutoOpenPageComponent } from './pages/auto-open-page.component';
import { ViberLinkPageComponent } from './pages/viber-link-page.component';
import { HistoryPageComponent } from './pages/history-page.component';
import { HideButtonPageComponent } from './pages/hide-button-page.component';
import { UnreadTitlePageComponent } from './pages/unread-title-page.component';
import { TrafficCookiesPageComponent } from './pages/traffic-cookies-page.component';
import { StorageConsentPageComponent } from './pages/storage-consent-page.component';

export const routes: Routes = [
  { path: '', component: SetupPageComponent, title: 'Setup' },
  { path: 'auto-open', component: AutoOpenPageComponent, title: '#51595 Auto open' },
  { path: 'auto-open/:step', component: AutoOpenPageComponent, title: '#51595 Auto open' },
  { path: 'viber-link', component: ViberLinkPageComponent, title: '#72959 Viber link' },
  { path: 'history', component: HistoryPageComponent, title: '#76642 History' },
  { path: 'hide-button', component: HideButtonPageComponent, title: '#76891 Hide button' },
  { path: 'unread-title', component: UnreadTitlePageComponent, title: '#78246 Unread title' },
  { path: 'traffic-cookies', component: TrafficCookiesPageComponent, title: '#78655 Traffic cookies' },
  { path: 'storage-consent', component: StorageConsentPageComponent, title: '#78655 Storage consent' },
  { path: '**', redirectTo: '' },
];
