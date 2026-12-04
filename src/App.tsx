import { useEffect, useMemo, useRef } from 'react';
import { useStore } from '@/store/useStore';
import { I18nContext, LANGUAGES, translate, type I18n } from '@/i18n';
import { useHashRoute } from '@/hooks/useHashRoute';
import { useObjectUrl } from '@/hooks/useObjectUrl';
import {
  scheduler,
  isNativeApp,
  themeService,
  notificationService,
  storageService,
  closeNativeAlarmScreen,
  focusNotifications,
  nativeAlarmScheduler,
  type DueEvent,
} from '@/services';
import { App as CapApp } from '@capacitor/app';
import { formatAlarmTime } from '@/utils/time';
import { upcomingEvents } from '@/utils/schedule';
import { resolveWallpaper } from '@/data/wallpapers';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { categoryIcon } from '@/data/categories';
import { Navigation } from '@/components/Navigation';
import { AlarmRinging } from '@/components/AlarmRinging';
import { TimerPage } from '@/pages/TimerPage';
import { Alarms } from '@/pages/Alarms';
import { History } from '@/pages/History';
import { Settings } from '@/pages/Settings';
import { makeAlarm } from '@/data/defaults';

export default function App() {
  const settings = useStore((s) => s.settings);
  const alarms = useStore((s) => s.alarms);
  const ringing = useStore((s) => s.ringing);
  const lastToast = useStore((s) => s.lastToast);
  const beginRing = useStore((s) => s.beginRing);
  const [route, navigate] = useHashRoute();

  const lang = LANGUAGES[settings.language] ?? LANGUAGES.en;
  const i18n = useMemo<I18n>(
    () => ({ lang, t: (key, vars) => translate(lang.dict, key, vars) }),
    [lang],
  );

  /* ---------------------------------------------------------------- theme */
  useEffect(() => {
    themeService.apply(settings.theme, settings.accent, settings.reducedMotion);
    return themeService.watchSystem(() =>
      themeService.apply(settings.theme, settings.accent, settings.reducedMotion),
    );
  }, [settings.theme, settings.accent, settings.reducedMotion]);

  /* -------------------------------------------------------------- language / dir */
  useEffect(() => {
    document.documentElement.lang = lang.code;
    document.documentElement.dir = lang.dir;
  }, [lang]);

  /* -------------------------------------------------------------- wallpaper */
  const customWallpaper = useStore((s) => s.customWallpapers[0]);
  const customUrl = useObjectUrl(
    () =>
      settings.wallpaperId === 'custom' && customWallpaper
        ? storageService.getWallpaper(customWallpaper.id)
        : undefined,
    [settings.wallpaperId, customWallpaper?.id],
  );

  const systemDark = useMediaQuery('(prefers-color-scheme: dark)');
  const resolvedDark =
    settings.theme === 'dark' || (settings.theme === 'system' && systemDark);

  useEffect(() => {
    const root = document.documentElement;
    if (settings.wallpaperId === 'custom' && customUrl) {
      root.style.setProperty('--wallpaper', `url("${customUrl}")`);
      root.style.setProperty('--scrim', 'rgba(4,6,12,0.4)');
      root.dataset.wallpaperScrim = 'dark';
      return;
    }
    const wp = resolveWallpaper(settings.wallpaperId, resolvedDark);
    root.style.setProperty('--wallpaper', wp.css);
    root.style.setProperty('--scrim', wp.scrim === 'dark' ? 'rgba(4,6,12,0.18)' : 'transparent');
    root.dataset.wallpaperScrim = wp.scrim;
  }, [settings.wallpaperId, customUrl, resolvedDark]);

  /* -------------------------------------------------------------- scheduler */
  const queueRef = useRef<DueEvent[]>([]);

  useEffect(() => {
    const onDue = (e: DueEvent) => {
      const s = useStore.getState();
      const alarm = s.alarms.find((a) => a.id === e.alarmId);
      if (!alarm) return;

      // Native: a "Stop" / "Snooze" tapped on the notification or the native
      // full-screen overlay, not the web ring screen — it never ran `doStop` /
      // `addSnooze`. When the alarm rang purely natively (screen was already
      // on, so the app was never opened to `beginRing` in the first place —
      // see nativeAlarmScheduler / AlarmService), there's no ring session or
      // history entry yet either; synthesize one so history and the 'once'
      // alarm's spent-marker end up the same as the web-UI path would leave
      // them.
      if (e.action === 'stop' || e.action === 'snooze') {
        const ringKind = e.kind === 'pre-alarm' ? 'pre-alarm' : 'alarm';

        // A *replayed* action was drained from the native queue when the app
        // launched — the user may have tapped it hours ago, and something else
        // (very likely another alarm) may be ringing right now. Record it and
        // nothing else: no screen dismissal, and never disturb a live session.
        if (e.replay) {
          if (!s.ringing) {
            s.beginRing(alarm, ringKind);
            if (e.action === 'stop') s.endRing('dismissed-no-task');
            else s.addSnooze();
          }
          if (e.action === 'snooze') {
            // addSnooze dates the snooze from *now*; use the moment the service
            // actually armed it, or drop it if that moment has already passed.
            const until = e.snoozeUntil && e.snoozeUntil > Date.now() ? e.snoozeUntil : undefined;
            s.updateAlarm(alarm.id, { snoozedUntil: until });
          }
          s.updateAlarm(alarm.id, { lastFiredKey: e.firedKey || `${Date.now()}` });
          return;
        }

        if (s.ringing?.alarmId !== alarm.id) s.beginRing(alarm, ringKind);
        if (e.action === 'stop') s.endRing('dismissed-no-task');
        else s.addSnooze();
        // Mark the occurrence spent so a 'once' alarm isn't re-armed for tomorrow.
        s.updateAlarm(alarm.id, { lastFiredKey: e.firedKey || `${Date.now()}` });
        void closeNativeAlarmScreen();
        return;
      }

      if (s.ringing) {
        queueRef.current.push(e);
        return;
      }
      // 'task': Stop was pressed on the native alarm screen of an alarm with a
      // wake-up task — go straight to the task, the alarm is still ringing.
      beginRing(alarm, e.kind === 'pre-alarm' ? 'pre-alarm' : 'alarm', e.action === 'task');
    };

    scheduler.configure(() => {
      const s = useStore.getState();
      return {
        alarms: s.alarms,
        settings: s.settings,
        activeAlarmIds: s.activeAlarmIds(),
        timerEndsAt: s.timerEndsAt,
      };
    }, onDue);
    scheduler.start();

    // Only re-sync when something that affects scheduling actually changes —
    // not on every ringing-phase tick or toast.
    const unsub = useStore.subscribe(
      (s) => [s.alarms, s.settings, s.activeProfileId, s.profiles, s.timerEndsAt] as const,
      () => scheduler.sync(),
      { equalityFn: (a, b) => a.every((v, i) => v === b[i]) },
    );
    return () => {
      unsub();
      scheduler.stop();
    };
  }, [beginRing]);

  /* ---------------------------------------------------------------- focus */
  useEffect(() => {
    // A free clock nobody answered is stopped at its check-in point; say so.
    const catchUp = () => {
      const before = useStore.getState();
      const name = before.focus.activities.find((a) => a.id === before.focus.run?.activityId)?.name;
      const stoppedAt = before.focusCatchUp();
      if (stoppedAt === undefined || !name) return;
      const d = new Date(stoppedAt);
      before.toast(`${name} stopped at ${formatAlarmTime(d.getHours(), d.getMinutes(), before.settings.hour24)}, no reply`);
    };
    catchUp();
    const resume = CapApp.addListener('resume', catchUp).catch(() => null);

    void focusNotifications.start(
      () => {
        const s = useStore.getState();
        return { focus: s.focus, hour24: s.settings.hour24 };
      },
      (onChange) =>
        useStore.subscribe(
          (s) => [s.focus.run, s.focus.activities, s.settings.hour24] as const,
          onChange,
          { equalityFn: (a, b) => a.every((v, i) => v === b[i]) },
        ),
    );
    nativeAlarmScheduler.onFocusTap(() => {
      useStore.getState().focusSetSide('focus');
      window.location.hash = '#/timer';
    });

    return () => {
      void resume.then((h) => h?.remove());
      focusNotifications.stop();
      nativeAlarmScheduler.onFocusTap(null);
    };
  }, []);

  /* Timer. Natively it's a real alarm (nativeAlarmScheduler); here we only
     clear it once it's due. On the web it rings from here, whichever screen
     is showing. */
  const timerEndsAt = useStore((s) => s.timerEndsAt);
  useEffect(() => {
    if (timerEndsAt == null) return;
    const id = window.setTimeout(() => {
      const s = useStore.getState();
      s.cancelTimer();
      if (isNativeApp || Date.now() - timerEndsAt > 60_000) return; // missed long ago: don't ring late
      const now = new Date();
      s.beginRing(
        makeAlarm(s.settings, {
          label: i18n.t('timer.title'),
          category: 'other',
          hour: now.getHours(),
          minute: now.getMinutes(),
          repeat: 'once',
          fadeInSeconds: 0,
          wakeUpTask: { type: 'none', difficulty: 'easy', rounds: 1 },
          strongAlert: { enabled: false, maxDurationMinutes: 5 },
        }),
        'timer',
      );
    }, Math.max(0, timerEndsAt - Date.now()));
    return () => window.clearTimeout(id);
  }, [timerEndsAt, i18n]);

  /* Drain the queue when the current alarm finishes. */
  useEffect(() => {
    if (ringing) return;
    const next = queueRef.current.shift();
    if (!next) return;
    const alarm = useStore.getState().alarms.find((a) => a.id === next.alarmId);
    if (alarm) beginRing(alarm, next.kind === 'pre-alarm' ? 'pre-alarm' : 'alarm');
  }, [ringing, beginRing]);

  /* ------------------------------------------------------ upcoming-alarm notification */
  useEffect(() => {
    // Native builds schedule real OS notifications via nativeAlarmScheduler.
    if (isNativeApp) return;
    if (!settings.notificationsEnabled || notificationService.permission() !== 'granted') return;
    let timer: number;
    const schedule = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      const events = upcomingEvents(
        alarms,
        settings,
        useStore.getState().activeAlarmIds(),
        now,
        6 * 3600_000,
      ).filter((e) => e.kind === 'alarm');
      if (events.length === 0) return;
      const next = events[0];
      const lead = next.at - 10 * 60_000;
      const fireAt = Math.max(lead, now + 1000);
      if (fireAt - now > 2_147_000_000) return;
      timer = window.setTimeout(() => {
        const alarm = alarms.find((a) => a.id === next.alarmId);
        if (alarm) {
          void notificationService.notify(i18n.t('home.nextAlarm'), {
            body: `${categoryIcon(alarm.category)} ${
              alarm.label || i18n.t(`category.${alarm.category}` as 'category.other')
            }`,
            tag: `upcoming-${alarm.id}`,
          });
        }
        // Re-evaluate only once this alarm has actually rung — never in a loop.
        timer = window.setTimeout(schedule, Math.max(1000, next.at - Date.now() + 5000));
      }, fireAt - now);
    };
    schedule();
    const onVis = () => document.visibilityState === 'visible' && schedule();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [alarms, settings, i18n]);

  return (
    <I18nContext.Provider value={i18n}>
      <div className="wallpaper-layer" />
      <div className="wallpaper-scrim" />
      <div className="stage-glow" aria-hidden="true" />

      <div className="mx-auto flex min-h-full max-w-md flex-col">
        <main className="flex-1 px-4 pb-24">
          {route === 'alarms' && <Alarms />}
          {route === 'timer' && <TimerPage />}
          {route === 'history' && <History />}
          {route === 'settings' && <Settings view="main" />}
          {route === 'advanced' && <Settings view="advanced" />}
        </main>
        <Navigation route={route} onNavigate={navigate} />
      </div>

      {ringing && <AlarmRinging />}
      {lastToast?.message && (
        <Toast key={lastToast.id} message={lastToast.message} action={lastToast.action} />
      )}
    </I18nContext.Provider>
  );
}

function Toast({
  message,
  action,
}: {
  message: string;
  action?: { label: string; run: () => void };
}) {
  const dismiss = useStore((s) => s.dismissToast);
  useEffect(() => {
    const t = window.setTimeout(dismiss, action ? 5000 : 2600);
    return () => window.clearTimeout(t);
  }, [dismiss, action]);
  return (
    <div
      role="status"
      className="toast-in glass fixed inset-x-0 bottom-[5.5rem] z-40 mx-auto flex w-fit max-w-[88vw] items-center gap-3 rounded-pill py-2 pl-4 pr-2 text-sm font-medium"
    >
      <span>{message}</span>
      {action && (
        <button
          type="button"
          onClick={() => {
            action.run();
            dismiss();
          }}
          className="rounded-pill px-3 py-1.5 font-semibold text-accent hover:bg-surface-2"
        >
          {action.label}
        </button>
      )}
    </div>
  );
}
