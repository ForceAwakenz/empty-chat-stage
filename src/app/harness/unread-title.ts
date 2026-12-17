/**
 * Site-side taps for #78246 (unread count in the page title while the tab is hidden):
 * a simulated hidden tab, the widget's status frames, its incoming messages, sounds and title writes.
 * Installed before the widget bundle loads, like the other harness bridges.
 */
import { WidgetHooks } from './widget-hooks';
import { widgetRoot } from './storage-consent';

declare global {
  interface Window {
    // Set by the widget's sound library after the first click on the page.
    audioRunning?: boolean;
  }
}

export interface StatusFrame {
  type: string;
  id: string;
}

export interface TitleEntry {
  t: number;
  title: string;
  hid: boolean;
  src: 'widget' | 'harness';
}

export interface WidgetProbe {
  open: boolean;
  badge: string;
  focused: boolean;
}

interface TapEvents {
  status: StatusFrame;
  incoming: unknown;
  sound: void;
  title: TitleEntry;
  simcancel: void;
  visibility: Event;
}

type TapHandler<K extends keyof TapEvents> = (payload: TapEvents[K]) => void;

// Background load: set by the page before a reload, applied here before the widget bundle runs.
// Not prefixed with "sp" so "reset visitor" and "clear widget storage" keep it.
export const START_HIDDEN_KEY = 'chatStage.startHidden';

// Status frames for these ids are fake: the backend must never see them.
const FAKE_ID_PREFIX = 'harness-';

const realHiddenGetter = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden')!.get!;
const realStateGetter = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')!.get!;

const handlers: { [K in keyof TapEvents]: Set<TapHandler<K>> } = {
  status: new Set(),
  incoming: new Set(),
  sound: new Set(),
  title: new Set(),
  simcancel: new Set(),
  visibility: new Set(),
};

let simulated = false;
let writingTitle = false;
let startedHidden = false;

/** Returns the function that removes the handler: pages call it on destroy. */
export function onTap<K extends keyof TapEvents>(name: K, handler: TapHandler<K>): () => void {
  handlers[name].add(handler);
  return () => handlers[name].delete(handler);
}

function emit<K extends keyof TapEvents>(name: K, payload: TapEvents[K]): void {
  handlers[name].forEach((handler) => handler(payload));
}

export function installUnreadTitleTaps(hooks: WidgetHooks): void {
  installVisibility();
  installWidgetFrames(hooks);
  installAudio();
  installTitle();
  applyStartHidden();
}

// Registered before the bundle, so it runs before the widget's own listener.
function installVisibility(): void {
  document.addEventListener('visibilitychange', (event) => {
    if (event.isTrusted && simulated) {
      clearSimulation();
      emit('simcancel', undefined);
    }
    emit('visibility', event);
  });
}

// Status frames of fake messages never reach the backend; the filter also records every frame.
function installWidgetFrames(hooks: WidgetHooks): void {
  hooks.outgoingFilters.push((data) => {
    const frame = parseStatusFrame(data);
    if (frame) emit('status', frame);
    return !frame?.id.startsWith(FAKE_ID_PREFIX);
  });
  hooks.incomingListeners.push((data) => {
    try {
      emit('incoming', JSON.parse(String(data)));
    } catch {
      // not JSON: nothing to report
    }
  });
}

function parseStatusFrame(data: unknown): StatusFrame | null {
  if (typeof data !== 'string') return null;
  try {
    const message = JSON.parse(data);
    const status = message?.event === 'status' && message.data?.status;
    return status ? { type: status.type, id: String(status.message_id) } : null;
  } catch {
    return null;
  }
}

// The widget's sound library plays through an AudioBufferSourceNode (its unlock buffer has length 1)
// or an HTML5 audio element.
function installAudio(): void {
  const nativeStart = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...args) {
    if (this.buffer && this.buffer.length > 1) emit('sound', undefined);
    return nativeStart.apply(this, args);
  };

  const nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
    if (String(this.src).startsWith('data:audio')) emit('sound', undefined);
    return nativePlay.apply(this);
  };
}

function installTitle(): void {
  new MutationObserver(() => {
    emit('title', { t: Date.now(), title: document.title, hid: document.hidden, src: writingTitle ? 'harness' : 'widget' });
  }).observe(document.querySelector('title')!, { childList: true, characterData: true, subtree: true });
}

function applyStartHidden(): void {
  try {
    if (!sessionStorage.getItem(START_HIDDEN_KEY)) return;
    sessionStorage.removeItem(START_HIDDEN_KEY);
  } catch {
    return;
  }
  simHide();
  startedHidden = true;
}

/** True once after a background load: the page then starts its hidden episode. */
export function consumeStartedHidden(): boolean {
  const value = startedHidden && simulated;
  startedHidden = false;
  return value;
}

// Own properties on document shadow the Document.prototype accessors.
export function simHide(): void {
  if (simulated) return;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  simulated = true;
  document.dispatchEvent(new Event('visibilitychange'));
}

export function simShow(): void {
  if (!simulated) return;
  clearSimulation();
  document.dispatchEvent(new Event('visibilitychange'));
}

function clearSimulation(): void {
  delete (document as { hidden?: boolean }).hidden;
  delete (document as { visibilityState?: string }).visibilityState;
  simulated = false;
}

export function isSimulated(): boolean {
  return simulated;
}

export function realVisibilityState(): string {
  return realStateGetter.call(document);
}

export function visibilityLabel(): string {
  return realHiddenGetter.call(document) ? 'real hidden' : document.hidden ? 'sim hidden' : 'visible';
}

/** Title written by the harness itself; the title tap reports src "harness" for it. */
export function setHarnessTitle(value: string): void {
  writingTitle = true;
  document.title = value;
  queueMicrotask(() => (writingTitle = false));
}

/** Selectors: App.svelte, Footer.svelte in onlinechats_client. */
export function probeWidget(): WidgetProbe {
  const root = widgetRoot();
  const badge = root?.querySelector('.bubble-new-message');
  return {
    open: !!root?.querySelector('.widget-panel.widget-open'),
    badge: badge?.textContent?.trim() ?? '',
    focused: root?.activeElement?.id === 'chat_input',
  };
}

/** Envelope and shapes: messages.ts wsMessageListener / getMessageFromStack. Returns false when the socket is not open. */
export function injectMessage(hooks: WidgetHooks, payload: Record<string, unknown>): boolean {
  const socket = hooks.widgetSocket;
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ event: 'message', data: payload }) }));
  return true;
}
