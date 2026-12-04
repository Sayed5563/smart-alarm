import { create } from 'zustand';
import { persist, createJSONStorage, subscribeWithSelector } from 'zustand/middleware';
import type {
  Alarm,
  AlarmHistoryEntry,
  AppSettings,
  CustomSoundMeta,
  CustomWallpaperMeta,
  DndConfig,
  ExportBundle,
  FocusActivity,
  FocusRun,
  FocusSpan,
  FocusState,
  HistoryOutcome,
  ID,
  Profile,
  RingingSession,
} from '@/types';
import { DEFAULT_SETTINGS, makeAlarm, MAX_ALERT_DURATION_MINUTES } from '@/data/defaults';
import { sanitizeAlarm } from '@/utils/validation';
import { newId } from '@/utils/id';
import { clamp, formatAlarmTime } from '@/utils/time';
import { addBlock, advance, blocksOn, closeSpan, dayKey, defaultFocusState } from '@/utils/focus';
import { storageService, audioService } from '@/services';

const STORAGE_KEY = 'smart-alarm:v1';
const UNDO_WINDOW_MS = 5_000;
const HISTORY_LIMIT = 250;
const DAY_MS = 86_400_000;
const FOCUS_KEEP_MS = 90 * DAY_MS;
const MIN_MS = 60_000;

export interface StoreState {
  alarms: Alarm[];
  settings: AppSettings;
  profiles: Profile[];
  activeProfileId: ID | null;
  history: AlarmHistoryEntry[];
  customSounds: CustomSoundMeta[];
  customWallpapers: CustomWallpaperMeta[];
  hasCustomWallpaper: boolean;
  /** When the running timer ends (epoch ms). Persisted, so it survives leaving
   *  the Home screen, the app being closed, and (natively) the phone sleeping. */
  timerEndsAt: number | null;
  /** The running timer's full length, for the countdown ring. */
  timerDurationMs: number | null;
  focus: FocusState;

  /** In-memory only. */
  ringing: RingingSession | null;
  lastToast: { id: number; message: string; action?: { label: string; run: () => void } } | null;
  /** In-memory only: the last deleted alarm, for the Undo toast (5 s). */
  lastDeleted: { alarm: Alarm; profileIds: ID[]; at: number } | null;

  // ---- alarms
  addAlarm: (partial?: Partial<Alarm>) => Alarm;
  updateAlarm: (id: ID, patch: Partial<Alarm>) => void;
  /** `undoable`: a user delete that shows the Undo toast. Discarding a new draft isn't. */
  deleteAlarm: (id: ID, opts?: { undoable?: boolean }) => void;
  /** Restores `id` only if it's still the last undoable deletion, within 5 s. */
  undoDelete: (id: ID) => void;
  toggleAlarm: (id: ID, enabled?: boolean) => void;
  duplicateAlarm: (id: ID) => void;
  quickSet: (minutesFromNow: number) => Alarm;
  startTimer: (ms: number) => void;
  cancelTimer: () => void;

  // ---- focus
  focusStart: (activityId: ID) => void;
  focusPause: () => void;
  focusResume: () => void;
  focusEndBlock: () => void;
  focusStartNextBlock: () => void;
  focusExtendBreak: (min: number) => void;
  focusDone: () => void;
  /**
   * Settles a stale run, prunes old data and snapshots today's targets.
   * Returns when a forgotten clock stopped (it is toasted, see `settle`).
   */
  focusCatchUp: () => number | undefined;
  /** The app was opened, resumed or a focus notification tapped: catch up, then check in a free clock. */
  focusWake: () => number | undefined;
  focusSaveActivity: (a: FocusActivity) => void;
  focusArchiveActivity: (id: ID) => void;
  focusSetDayStart: (h: number) => void;
  focusSetSide: (side: 'focus' | 'timer') => void;

  // ---- settings
  updateSettings: (patch: Partial<AppSettings>) => void;
  updateDefaults: (patch: Partial<AppSettings['defaults']>) => void;
  updateDnd: (patch: Partial<DndConfig>) => void;
  setAudioUnlocked: (v: boolean) => void;

  // ---- profiles
  activeAlarmIds: () => ID[] | null;
  addProfile: (name: string) => Profile;
  renameProfile: (id: ID, name: string) => void;
  duplicateProfile: (id: ID) => void;
  deleteProfile: (id: ID) => void;
  activateProfile: (id: ID | null) => void;
  setProfileAlarms: (id: ID, alarmIds: ID[]) => void;

  // ---- custom media
  addCustomSound: (file: File) => Promise<CustomSoundMeta | { error: string }>;
  deleteCustomSound: (id: ID) => Promise<void>;
  setCustomWallpaper: (meta: CustomWallpaperMeta) => void;
  clearCustomWallpaper: () => Promise<void>;

  // ---- history
  clearHistory: () => void;

  // ---- ringing lifecycle
  beginRing: (alarm: Alarm, kind: RingingSession['kind'], openTask?: boolean) => void;
  addSnooze: () => void;
  recordTaskFailure: () => void;
  setRingPhase: (phase: RingingSession['phase']) => void;
  endRing: (outcome: HistoryOutcome, taskCompleted?: boolean) => void;

  // ---- data
  exportBundle: () => ExportBundle;
  importBundle: (bundle: ExportBundle) => void;
  resetAll: () => Promise<void>;
  toast: (message: string, action?: { label: string; run: () => void }) => void;
  dismissToast: () => void;
}

function cloneDefaults(): AppSettings {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as AppSettings;
}

/** Spans of the open focus/free phase, closed at `now`. Break and paused have none. */
function openSpans(f: FocusState, now: number): FocusSpan[] {
  const r = f.run;
  if (!r) return [];
  if (r.phase === 'focus') {
    return now > r.phaseStart ? [{ activityId: r.activityId, start: r.phaseStart, end: now, day: dayKey(r.phaseStart, f.dayStartHour) }] : [];
  }
  if (r.phase === 'free') return closeSpan(r.activityId, r.phaseStart, now, f.dayStartHour);
  return [];
}

function cyclesOf(f: FocusState, r: FocusRun) {
  return f.activities.find((a) => a.id === r.activityId)?.cycles ?? null;
}

/** Today's targets: every active activity's current minutes. */
function targetsOf(activities: FocusActivity[]): Record<ID, number> {
  return Object.fromEntries(activities.filter((a) => !a.archived).map((a) => [a.id, a.dailyMinutes]));
}

/** day -> activity -> count; anything else (like the old day -> count) is dropped. */
function validBlocks(v: unknown): FocusState['blocksDone'] {
  if (!v || typeof v !== 'object') return {};
  const out: FocusState['blocksDone'] = {};
  for (const [day, per] of Object.entries(v)) {
    if (!per || typeof per !== 'object' || Array.isArray(per)) continue;
    out[day] = Object.fromEntries(
      Object.entries(per).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1])),
    );
  }
  return out;
}

function validFocus(v: unknown): v is Partial<FocusState> & Pick<FocusState, 'activities'> {
  if (!v || typeof v !== 'object') return false;
  const f = v as Partial<FocusState>;
  return Array.isArray(f.activities) && (f.spans === undefined || Array.isArray(f.spans)) && (f.days === undefined || Array.isArray(f.days));
}

/** Persisted state -> live state. Old storage without `focus` gets the default activities. */
export function mergePersisted(persisted: unknown, current: StoreState): StoreState {
  const p = (persisted ?? {}) as Partial<StoreState>;
  const base = makeAlarm(DEFAULT_SETTINGS);
  const fallback = defaultFocusState(Date.now());
  const pf = p.focus;
  const focus: FocusState = validFocus(pf)
    ? {
        ...fallback,
        ...pf,
        spans: pf.spans ?? [],
        days: pf.days ?? [],
        blocksDone: validBlocks(pf.blocksDone),
        run: pf.run ?? null,
        dayStartHour:
          typeof pf.dayStartHour === 'number' && Number.isFinite(pf.dayStartHour)
            ? clamp(Math.round(pf.dayStartHour), 0, 23)
            : fallback.dayStartHour,
        side: pf.side === 'timer' ? 'timer' : 'focus',
      }
    : fallback;
  return {
    ...current,
    ...p,
    settings: { ...cloneDefaults(), ...(p.settings ?? {}) },
    alarms: Array.isArray(p.alarms)
      ? p.alarms.map((a) => sanitizeAlarm(a, { ...base, id: newId() }, { keepRuntimeState: true }))
      : [],
    history: Array.isArray(p.history) ? p.history.slice(0, HISTORY_LIMIT) : [],
    profiles: Array.isArray(p.profiles) ? p.profiles : [],
    focus,
    ringing: null,
    lastToast: null,
    lastDeleted: null,
  };
}

export const useStore = create<StoreState>()(
  subscribeWithSelector(
    persist(
    (set, get) => {
      /**
       * `advance` to `now`. A forgotten clock it stops is toasted here, the one
       * place, so the note is never lost whichever action settles it first.
       */
      const settle = (now: number): { state: FocusState; stoppedAt?: number } => {
        const before = get().focus;
        const out = advance(before, now);
        const name = before.activities.find((a) => a.id === before.run?.activityId)?.name;
        if (out.stoppedAt !== undefined && name) {
          const d = new Date(out.stoppedAt);
          get().toast(`${name} stopped at ${formatAlarmTime(d.getHours(), d.getMinutes(), get().settings.hour24)}, no reply`);
        }
        return out;
      };
      return {
      alarms: [],
      settings: cloneDefaults(),
      profiles: [],
      activeProfileId: null,
      history: [],
      customSounds: [],
      customWallpapers: [],
      hasCustomWallpaper: false,
      timerEndsAt: null,
      timerDurationMs: null,
      focus: defaultFocusState(Date.now()),
      lastDeleted: null,
      ringing: null,
      lastToast: null,

      addAlarm: (partial) => {
        const alarm = makeAlarm(get().settings, partial);
        set((s) => ({ alarms: [...s.alarms, alarm] }));
        // New alarms join the active profile automatically.
        const pid = get().activeProfileId;
        if (pid) {
          set((s) => ({
            profiles: s.profiles.map((p) =>
              p.id === pid ? { ...p, activeAlarmIds: [...p.activeAlarmIds, alarm.id] } : p,
            ),
          }));
        }
        return alarm;
      },

      updateAlarm: (id, patch) =>
        set((s) => ({
          alarms: s.alarms.map((a) => {
            if (a.id !== id) return a;
            const next = { ...a, ...patch } as Alarm;
            // Changing the time / repeat re-arms a spent 'once' alarm. Compare
            // values: Save sends the whole alarm, so mere presence of the keys
            // would wipe the marker of a just-renamed, mid-snooze alarm.
            const slotChanged =
              next.hour !== a.hour ||
              next.minute !== a.minute ||
              next.repeat !== a.repeat ||
              next.customDays.join() !== a.customDays.join();
            if (slotChanged) next.lastFiredKey = undefined;
            next.strongAlert.maxDurationMinutes = clamp(
              next.strongAlert.maxDurationMinutes,
              1,
              MAX_ALERT_DURATION_MINUTES,
            );
            next.volume = clamp(next.volume, 0, 1);
            next.snoozeMinutes = clamp(Math.trunc(next.snoozeMinutes), 1, 60);
            return next;
          }),
        })),

      deleteAlarm: (id, opts) =>
        set((s) => {
          const alarm = s.alarms.find((a) => a.id === id);
          return {
            alarms: s.alarms.filter((a) => a.id !== id),
            profiles: s.profiles.map((p) => ({
              ...p,
              activeAlarmIds: p.activeAlarmIds.filter((x) => x !== id),
            })),
            ringing: s.ringing?.alarmId === id ? null : s.ringing,
            lastDeleted: alarm && opts?.undoable
              ? {
                  alarm,
                  profileIds: s.profiles.filter((p) => p.activeAlarmIds.includes(id)).map((p) => p.id),
                  at: Date.now(),
                }
              : s.lastDeleted,
          };
        }),

      undoDelete: (id) =>
        set((s) => {
          const d = s.lastDeleted;
          if (!d || d.alarm.id !== id) return {};
          if (Date.now() - d.at > UNDO_WINDOW_MS) return { lastDeleted: null };
          return {
            alarms: [...s.alarms, d.alarm],
            profiles: s.profiles.map((p) =>
              d.profileIds.includes(p.id)
                ? { ...p, activeAlarmIds: [...p.activeAlarmIds, d.alarm.id] }
                : p,
            ),
            lastDeleted: null,
          };
        }),

      toggleAlarm: (id, enabled) =>
        set((s) => ({
          alarms: s.alarms.map((a) => {
            if (a.id !== id) return a;
            const on = enabled ?? !a.enabled;
            // Re-enabling arms it fresh — forget that it already rang once.
            return { ...a, enabled: on, snoozedUntil: undefined, lastFiredKey: on ? undefined : a.lastFiredKey };
          }),
        })),

      duplicateAlarm: (id) => {
        const src = get().alarms.find((a) => a.id === id);
        if (!src) return;
        get().addAlarm({
          ...src,
          id: undefined,
          label: src.label ? `${src.label} (copy)` : '',
          createdAt: Date.now(),
          snoozedUntil: undefined,
          lastFiredKey: undefined,
        });
      },

      startTimer: (ms) => set({ timerEndsAt: Date.now() + ms, timerDurationMs: ms }),
      cancelTimer: () => set({ timerEndsAt: null, timerDurationMs: null }),

      quickSet: (minutesFromNow) => {
        const t = new Date(Date.now() + minutesFromNow * 60_000);
        return get().addAlarm({
          hour: t.getHours(),
          minute: t.getMinutes(),
          repeat: 'once',
          label: `+${minutesFromNow} min`,
          category: 'other',
        });
      },

      // ---- focus
      focusStart: (activityId) => {
        const now = Date.now();
        const f = settle(now).state;
        const r = f.run;
        const a = f.activities.find((x) => x.id === activityId);
        if (!a || (r && r.activityId === activityId && (r.phase === 'focus' || r.phase === 'free'))) {
          set({ focus: f });
          return;
        }
        const spans = [...f.spans, ...openSpans(f, now)];
        // A block cut short by switching away still counts, with no break after it.
        const blocksDone =
          r && r.phase === 'focus' ? addBlock(f.blocksDone, dayKey(r.phaseStart, f.dayStartHour), r.activityId) : f.blocksDone;
        const run: FocusRun = a.cycles
          ? {
              activityId,
              phase: 'focus',
              phaseStart: now,
              phaseEndsAt: now + a.cycles.focusMin * MIN_MS,
              block: blocksOn({ blocksDone }, dayKey(now, f.dayStartHour), activityId) + 1,
              lastCheckIn: now,
            }
          : { activityId, phase: 'free', phaseStart: now, phaseEndsAt: null, block: 0, lastCheckIn: now };
        set({ focus: { ...f, spans, blocksDone, run } });
      },

      focusPause: () => {
        const now = Date.now();
        const f = settle(now).state;
        const r = f.run;
        if (!r || (r.phase !== 'focus' && r.phase !== 'free')) {
          set({ focus: f });
          return;
        }
        const run: FocusRun = {
          ...r,
          phase: 'paused',
          pausedFrom: r.phase,
          pausedRemainingMs: r.phase === 'focus' && r.phaseEndsAt !== null ? Math.max(0, r.phaseEndsAt - now) : undefined,
          phaseStart: now,
          phaseEndsAt: null,
        };
        set({ focus: { ...f, spans: [...f.spans, ...openSpans(f, now)], run } });
      },

      focusResume: () => {
        const now = Date.now();
        const f = settle(now).state;
        const r = f.run;
        if (!r || r.phase !== 'paused' || !r.pausedFrom) {
          set({ focus: f });
          return;
        }
        const { pausedFrom, pausedRemainingMs, ...rest } = r;
        const run: FocusRun = {
          ...rest,
          phase: pausedFrom,
          phaseStart: now,
          phaseEndsAt: pausedFrom === 'focus' ? now + (pausedRemainingMs ?? 0) : null,
          lastCheckIn: now,
        };
        set({ focus: { ...f, run } });
      },

      focusEndBlock: () => {
        const now = Date.now();
        const f = settle(now).state;
        const r = f.run;
        const cycles = r && r.phase === 'focus' ? cyclesOf(f, r) : null;
        if (!r || !cycles) {
          set({ focus: f });
          return;
        }
        const day = dayKey(r.phaseStart, f.dayStartHour);
        const n = blocksOn(f, day, r.activityId) + 1;
        const brk = n % cycles.longEvery === 0 ? cycles.longBreakMin : cycles.breakMin;
        set({
          focus: {
            ...f,
            spans: [...f.spans, ...openSpans(f, now)],
            blocksDone: addBlock(f.blocksDone, day, r.activityId),
            run: { ...r, phase: 'break', phaseStart: now, phaseEndsAt: now + brk * MIN_MS },
          },
        });
      },

      focusStartNextBlock: () => {
        const now = Date.now();
        const f = settle(now).state;
        const r = f.run;
        const cycles = r && r.phase === 'break' ? cyclesOf(f, r) : null;
        if (!r || !cycles) {
          set({ focus: f });
          return;
        }
        const block = blocksOn(f, dayKey(now, f.dayStartHour), r.activityId) + 1;
        set({ focus: { ...f, run: { ...r, phase: 'focus', phaseStart: now, phaseEndsAt: now + cycles.focusMin * MIN_MS, block } } });
      },

      focusExtendBreak: (min) => {
        const now = Date.now();
        const f = settle(now).state;
        const r = f.run;
        if (!r || r.phase !== 'break') {
          set({ focus: f });
          return;
        }
        set({ focus: { ...f, run: { ...r, phaseEndsAt: Math.max(r.phaseEndsAt ?? now, now) + min * MIN_MS } } });
      },

      focusDone: () => {
        const now = Date.now();
        const f = settle(now).state;
        set({ focus: { ...f, spans: [...f.spans, ...openSpans(f, now)], run: null } });
      },

      focusCatchUp: () => {
        const now = Date.now();
        const { state, stoppedAt } = settle(now);
        const today = dayKey(now, state.dayStartHour);
        const cutoff = now - FOCUS_KEEP_MS;
        const cutoffDay = dayKey(cutoff, state.dayStartHour);
        const spans = state.spans.filter((sp) => sp.end >= cutoff);
        const kept = state.days.filter((d) => d.day >= cutoffDay);
        const days = kept.some((d) => d.day === today) ? kept : [...kept, { day: today, targets: targetsOf(state.activities) }];
        const blocksDone = Object.fromEntries(Object.entries(state.blocksDone).filter(([day]) => day >= cutoffDay));
        set({ focus: { ...state, spans, days, blocksDone } });
        return stoppedAt;
      },

      focusWake: () => {
        const stoppedAt = get().focusCatchUp();
        const f = get().focus;
        const r = f.run;
        // Past the grace period the clock was stopped above; within it, this is the reply.
        if (r && r.phase === 'free') set({ focus: { ...f, run: { ...r, lastCheckIn: Date.now() } } });
        return stoppedAt;
      },

      focusSaveActivity: (a) =>
        set((s) => {
          const activities = s.focus.activities.some((x) => x.id === a.id)
            ? s.focus.activities.map((x) => (x.id === a.id ? a : x))
            : [...s.focus.activities, a];
          // Today is judged by the target it ends with, so the edit goes into today's snapshot too.
          const today = dayKey(Date.now(), s.focus.dayStartHour);
          const days = s.focus.days.some((d) => d.day === today)
            ? s.focus.days.map((d) => (d.day === today ? { ...d, targets: { ...d.targets, [a.id]: a.dailyMinutes } } : d))
            : [...s.focus.days, { day: today, targets: targetsOf(activities) }];
          return { focus: { ...s.focus, activities, days } };
        }),

      focusArchiveActivity: (id) => {
        // A run on an archived activity would have nowhere to show, so end it first.
        if (get().focus.run?.activityId === id) get().focusDone();
        set((s) => ({
          focus: { ...s.focus, activities: s.focus.activities.map((x) => (x.id === id ? { ...x, archived: true } : x)) },
        }));
      },

      focusSetDayStart: (h) => set((s) => ({ focus: { ...s.focus, dayStartHour: clamp(Math.round(h), 0, 23) } })),

      focusSetSide: (side) => set((s) => ({ focus: { ...s.focus, side } })),

      updateSettings: (patch) => set((s) => ({ settings: { ...s.settings, ...patch } })),
      updateDefaults: (patch) =>
        set((s) => ({ settings: { ...s.settings, defaults: { ...s.settings.defaults, ...patch } } })),
      updateDnd: (patch) =>
        set((s) => ({ settings: { ...s.settings, dnd: { ...s.settings.dnd, ...patch } } })),
      setAudioUnlocked: (v) => set((s) => ({ settings: { ...s.settings, audioUnlocked: v } })),

      activeAlarmIds: () => {
        const { activeProfileId, profiles } = get();
        if (!activeProfileId) return null;
        return profiles.find((p) => p.id === activeProfileId)?.activeAlarmIds ?? null;
      },

      addProfile: (name) => {
        const profile: Profile = {
          id: newId(),
          name: name.trim() || 'Profile',
          activeAlarmIds: get().alarms.map((a) => a.id),
          createdAt: Date.now(),
        };
        set((s) => ({ profiles: [...s.profiles, profile] }));
        return profile;
      },
      renameProfile: (id, name) =>
        set((s) => ({
          profiles: s.profiles.map((p) => (p.id === id ? { ...p, name: name.trim() || p.name } : p)),
        })),
      duplicateProfile: (id) => {
        const src = get().profiles.find((p) => p.id === id);
        if (!src) return;
        set((s) => ({
          profiles: [
            ...s.profiles,
            { ...src, id: newId(), name: `${src.name} (copy)`, createdAt: Date.now() },
          ],
        }));
      },
      deleteProfile: (id) =>
        set((s) => ({
          profiles: s.profiles.filter((p) => p.id !== id),
          activeProfileId: s.activeProfileId === id ? null : s.activeProfileId,
        })),
      activateProfile: (id) => set({ activeProfileId: id }),
      setProfileAlarms: (id, alarmIds) =>
        set((s) => ({
          profiles: s.profiles.map((p) => (p.id === id ? { ...p, activeAlarmIds: [...alarmIds] } : p)),
        })),

      addCustomSound: async (file) => {
        const id = newId();
        try {
          await storageService.putSound(id, file);
        } catch {
          return { error: 'Could not save this file (storage may be full).' };
        }
        const meta: CustomSoundMeta = {
          id,
          name: file.name.replace(/\.[^.]+$/, '') || 'Custom sound',
          mime: file.type || 'audio/mpeg',
          size: file.size,
          createdAt: Date.now(),
        };
        set((s) => ({ customSounds: [...s.customSounds, meta] }));
        return meta;
      },
      deleteCustomSound: async (id) => {
        await storageService.deleteSound(id);
        audioService.forget(`custom:${id}`);
        set((s) => ({
          customSounds: s.customSounds.filter((c) => c.id !== id),
          alarms: s.alarms.map((a) =>
            a.soundId === `custom:${id}` ? { ...a, soundId: s.settings.defaults.soundId } : a,
          ),
        }));
      },
      setCustomWallpaper: (meta) =>
        set((s) => ({
          customWallpapers: [meta],
          hasCustomWallpaper: true,
          settings: { ...s.settings, wallpaperId: 'custom' },
        })),
      clearCustomWallpaper: async () => {
        const metas = get().customWallpapers;
        await Promise.all(metas.map((m) => storageService.deleteWallpaper(m.id)));
        set((s) => ({
          customWallpapers: [],
          hasCustomWallpaper: false,
          settings:
            s.settings.wallpaperId === 'custom'
              ? { ...s.settings, wallpaperId: DEFAULT_SETTINGS.wallpaperId }
              : s.settings,
        }));
      },

      clearHistory: () => set({ history: [] }),

      beginRing: (alarm, kind, openTask) => {
        const now = Date.now();
        const session: RingingSession = {
          id: newId(),
          alarmId: alarm.id,
          alarm,
          kind,
          startedAt: now,
          snoozeCount: alarm.snoozedUntil ? 1 : 0,
          wakeTaskFailures: 0,
          phase: 'ringing',
          openTask,
        };
        set({ ringing: session });

        if (kind === 'alarm' || kind === 'test' || kind === 'timer') {
          const entry: AlarmHistoryEntry = {
            id: session.id,
            alarmId: alarm.id,
            alarmLabel: alarm.label || (kind === 'timer' ? 'Timer' : 'Alarm'),
            category: alarm.category,
            triggeredAt: now,
            snoozeCount: 0,
            wakeTaskRequired: alarm.wakeUpTask.type !== 'none',
            wakeTaskFailures: 0,
            outcome: 'missed',
            wasTest: kind === 'test',
            wasTimer: kind === 'timer',
          };
          set((s) => ({ history: [entry, ...s.history].slice(0, HISTORY_LIMIT) }));
        }

        // Clear the fired-occurrence marker for 'once' alarms handled in endRing.
        if (kind === 'alarm') {
          set((s) => ({
            alarms: s.alarms.map((a) =>
              a.id === alarm.id ? { ...a, lastFiredKey: `${now}` } : a,
            ),
          }));
        }
      },

      addSnooze: () => {
        const r = get().ringing;
        if (!r) return;
        const mins = r.alarm.snoozeMinutes;
        const until = Date.now() + mins * 60_000;
        set((s) => ({
          alarms: s.alarms.map((a) => (a.id === r.alarmId ? { ...a, snoozedUntil: until } : a)),
          ringing: null,
          history: s.history.map((h) =>
            h.id === r.id ? { ...h, snoozeCount: h.snoozeCount + 1, outcome: 'missed' } : h,
          ),
        }));
      },

      recordTaskFailure: () =>
        set((s) => ({
          ringing: s.ringing
            ? { ...s.ringing, wakeTaskFailures: s.ringing.wakeTaskFailures + 1 }
            : null,
          history: s.ringing
            ? s.history.map((h) =>
                h.id === s.ringing!.id ? { ...h, wakeTaskFailures: h.wakeTaskFailures + 1 } : h,
              )
            : s.history,
        })),

      setRingPhase: (phase) =>
        set((s) => ({ ringing: s.ringing ? { ...s.ringing, phase } : null })),

      endRing: (outcome, taskCompleted) => {
        const r = get().ringing;
        set({ ringing: null });
        if (!r) return;

        // 'once' alarms disable themselves after ringing; clear any snooze.
        set((s) => ({
          alarms: s.alarms.map((a) => {
            if (a.id !== r.alarmId) return a;
            const cleared = { ...a, snoozedUntil: undefined };
            if (r.kind === 'alarm' && a.repeat === 'once') cleared.enabled = false;
            return cleared;
          }),
        }));

        if (r.kind === 'pre-alarm') return;

        set((s) => ({
          history: s.history.map((h) =>
            h.id === r.id
              ? {
                  ...h,
                  stoppedAt: Date.now(),
                  outcome,
                  wakeTaskCompleted: h.wakeTaskRequired ? Boolean(taskCompleted) : undefined,
                }
              : h,
          ),
        }));
      },

      exportBundle: () => {
        const s = get();
        return {
          version: 1,
          exportedAt: Date.now(),
          alarms: s.alarms.map((a) => ({ ...a, snoozedUntil: undefined, lastFiredKey: undefined })),
          settings: s.settings,
          profiles: s.profiles,
          activeProfileId: s.activeProfileId,
          history: s.history,
          customSounds: s.customSounds,
          customWallpapers: s.customWallpapers,
        };
      },

      importBundle: (bundle) => {
        const base = makeAlarm(DEFAULT_SETTINGS);
        set({
          alarms: bundle.alarms.map((a) => sanitizeAlarm(a, { ...base, id: newId() })),
          settings: { ...cloneDefaults(), ...bundle.settings, audioUnlocked: false },
          profiles: Array.isArray(bundle.profiles) ? bundle.profiles : [],
          activeProfileId: bundle.activeProfileId ?? null,
          history: Array.isArray(bundle.history) ? bundle.history.slice(0, HISTORY_LIMIT) : [],
        });
      },

      resetAll: async () => {
        await storageService.clearAllBlobs();
        set({
          alarms: [],
          settings: cloneDefaults(),
          profiles: [],
          activeProfileId: null,
          history: [],
          customSounds: [],
          customWallpapers: [],
          hasCustomWallpaper: false,
          ringing: null,
          // The notification subscription sees the run go and cancels what was booked.
          focus: defaultFocusState(Date.now()),
        });
      },

      toast: (message, action) => set({ lastToast: { id: Date.now(), message, action } }),
      dismissToast: () => set({ lastToast: null }),
      };
    },
    {
      name: STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => {
        try {
          localStorage.getItem('x');
          return localStorage;
        } catch {
          // Memory fallback so the app still runs when storage is blocked.
          const mem = new Map<string, string>();
          return {
            getItem: (k: string) => mem.get(k) ?? null,
            setItem: (k: string, v: string) => void mem.set(k, v),
            removeItem: (k: string) => void mem.delete(k),
          };
        }
      }),
      partialize: (s) => ({
        alarms: s.alarms,
        settings: s.settings,
        profiles: s.profiles,
        activeProfileId: s.activeProfileId,
        history: s.history,
        customSounds: s.customSounds,
        customWallpapers: s.customWallpapers,
        hasCustomWallpaper: s.hasCustomWallpaper,
        timerEndsAt: s.timerEndsAt,
        timerDurationMs: s.timerDurationMs,
        focus: s.focus,
      }),
      merge: (persisted, current) => mergePersisted(persisted, current),
    },
    ),
  ),
);
