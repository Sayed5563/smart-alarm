import { LocalNotifications, type LocalNotificationSchema } from '@capacitor/local-notifications';
import { CHECK_EVERY_MS, countedMs, dayKey, remainingMs } from '@/utils/focus';
import { formatAlarmTime } from '@/utils/time';
import type { FocusState } from '@/types';
import { isNativeApp } from './platform';

/**
 * Focus tracker notifications, booked ahead of time so they arrive with the
 * app closed. They live in their own id range, which the alarm scheduler
 * leaves alone (its ids are always below 2_000_000_000), and carry only
 * `extra: { focus: true }` so the alarm listeners never read them as a firing.
 */
export const FOCUS_ID_BASE = 2_000_000_000;

export function isFocusNotifId(id: number): boolean {
  return id >= FOCUS_ID_BASE && id < FOCUS_ID_BASE + 100;
}

const CHANNEL = 'focus';
const QUIET_CHANNEL = 'focus_quiet';
const MIN = 60000;
const DEBOUNCE_MS = 300;

function formatLimit(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h}h ${m}m`;
  return h ? `${h}h` : `${m}m`;
}

function note(offset: number, at: number, title: string, body: string, channelId: string): LocalNotificationSchema {
  return {
    id: FOCUS_ID_BASE + offset,
    title,
    body,
    schedule: { at: new Date(at), allowWhileIdle: true },
    channelId,
    smallIcon: 'ic_stat_alarm',
    extra: { focus: true },
  };
}

/** What should be booked for the current run. Only future times. */
export function plannedFocusNotifications(s: FocusState, now: number, hour24 = true): LocalNotificationSchema[] {
  const r = s.run;
  if (!r || r.phase === 'paused') return [];
  const a = s.activities.find((x) => x.id === r.activityId);
  if (!a) return [];
  const out: LocalNotificationSchema[] = [];

  if (r.phase === 'focus' && r.phaseEndsAt !== null && a.cycles) {
    // Same break length `advance` will pick when the block ends.
    const n = (s.blocksDone[dayKey(r.phaseStart, s.dayStartHour)] ?? 0) + 1;
    const brk = n % a.cycles.longEvery === 0 ? a.cycles.longBreakMin : a.cycles.breakMin;
    const back = new Date(r.phaseEndsAt + brk * MIN);
    out.push(
      note(0, r.phaseEndsAt, 'Break time', `Block ${r.block} done. Back at ${formatAlarmTime(back.getHours(), back.getMinutes(), hour24)}.`, CHANNEL),
    );
  }

  if (r.phase === 'break' && r.phaseEndsAt !== null) {
    out.push(note(1, r.phaseEndsAt, 'Break over', `Ready for block ${r.block + 1}?`, CHANNEL));
  }

  if (a.type === 'limit' && (r.phase === 'focus' || r.phase === 'free')) {
    const today = dayKey(now, s.dayStartHour);
    const at = now + remainingMs(a, countedMs(s, a.id, today, now));
    // A focus block stops counting at its end; a new day starts from zero.
    const reached = r.phase === 'free' || (r.phaseEndsAt !== null && at <= r.phaseEndsAt);
    if (reached && dayKey(at, s.dayStartHour) === today) {
      out.push(note(2, at, `${a.name}: ${formatLimit(a.dailyMinutes)} limit reached`, '', QUIET_CHANNEL));
    }
  }

  if (r.phase === 'free') {
    out.push(note(3, r.lastCheckIn + CHECK_EVERY_MS, `Still ${a.name.toLowerCase()}?`, 'Open the app to keep counting.', CHANNEL));
  }

  return out.filter((n) => (n.schedule?.at?.getTime() ?? 0) > now);
}

type Snapshot = { focus: FocusState; hour24: boolean };

export class FocusNotifications {
  private getState: (() => Snapshot) | null = null;
  private unsub: (() => void) | null = null;
  private listener: { remove: () => Promise<void> } | null = null;
  private timer = 0;
  /** Every rebook runs after the previous one, so cancel/schedule pairs never interleave. */
  private chain: Promise<void> = Promise.resolve();

  /**
   * Native only. `subscribe` should call back when `focus.run`,
   * `focus.activities` (or the 12/24h setting) change. `onOpen` runs when a
   * Focus notification is tapped.
   */
  async start(
    getState: () => Snapshot,
    subscribe: (onChange: () => void) => () => void,
    opts: { native?: boolean; onOpen?: () => void } = {},
  ): Promise<void> {
    if (!(opts.native ?? isNativeApp) || this.getState) return;
    this.getState = getState;

    try {
      await LocalNotifications.createChannel({
        id: CHANNEL,
        name: 'Focus',
        description: 'Block over, break over, still going?',
        importance: 3,
        visibility: 1,
      });
      await LocalNotifications.createChannel({
        id: QUIET_CHANNEL,
        name: 'Focus limits',
        description: 'A daily limit was reached',
        importance: 2,
        visibility: 1,
      });
    } catch {
      /* best effort */
    }

    if (opts.onOpen) {
      const onOpen = opts.onOpen;
      try {
        const handle = await LocalNotifications.addListener('localNotificationActionPerformed', (e) => {
          if (e.notification.extra?.focus === true) onOpen();
        });
        if (this.getState !== getState) {
          void handle.remove();
          return;
        }
        this.listener = handle;
      } catch {
        /* no tap handling, the app still opens */
      }
    }
    // stop() (or another start) ran while we were awaiting.
    if (this.getState !== getState) return;

    this.unsub = subscribe(() => this.sync());
    this.sync();
  }

  stop(): void {
    window.clearTimeout(this.timer);
    this.unsub?.();
    this.unsub = null;
    void this.listener?.remove();
    this.listener = null;
    this.getState = null;
  }

  sync(): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.chain = this.chain.then(() => this.rebook());
    }, DEBOUNCE_MS);
  }

  private async rebook(): Promise<void> {
    if (!this.getState) return;
    try {
      const pending = await LocalNotifications.getPending();
      const ours = pending.notifications.filter((n) => isFocusNotifId(n.id));
      if (ours.length) await LocalNotifications.cancel({ notifications: ours.map((n) => ({ id: n.id })) });
      if (!this.getState) return;
      const { focus, hour24 } = this.getState();
      const notifications = plannedFocusNotifications(focus, Date.now(), hour24);
      if (notifications.length) await LocalNotifications.schedule({ notifications });
    } catch {
      /* best effort */
    }
  }
}

export const focusNotifications = new FocusNotifications();
