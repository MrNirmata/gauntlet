// Providers send pings and hidden reasoning for minutes before the first
// text. None of it is a ModelEvent, so a timer that watches the events of a
// client kills calls that are alive. The transport reports each chunk here,
// under the signal it was called with, and a timer that made the signal hears
// it. Every wrapper that passes its signal on keeps this working.
const listeners = new WeakMap<AbortSignal, () => void>();

export function watchActivity(signal: AbortSignal, listener: () => void): void {
  listeners.set(signal, listener);
}

export function noteActivity(signal: AbortSignal | undefined): void {
  if (signal) listeners.get(signal)?.();
}
