import type { HostClient } from '@openchamber/sdk';

/**
 * Polls a slower endpoint next to `/stats` while the frame is visible. Failures
 * keep the last value: `/stats` already tells the user when the service is gone.
 */
export const startSidePoller = <T>(
  host: HostClient,
  path: string,
  intervalMs: number,
  read: (body: string) => T | null,
  onValue: (value: T) => void,
): void => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  const poll = async (): Promise<void> => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (inFlight || document.visibilityState !== 'visible') return;
    inFlight = true;
    try {
      const response = await host.serviceRequest({ method: 'GET', path });
      const value = response.status === 200 ? read(response.body) : null;
      if (value !== null) onValue(value);
    } catch {
      // Asked again after the interval.
    }
    inFlight = false;
    timer = setTimeout(() => void poll(), intervalMs);
  };
  document.addEventListener('visibilitychange', () => void poll());
  window.addEventListener('pagehide', () => { if (timer) clearTimeout(timer); });
  void poll();
};
