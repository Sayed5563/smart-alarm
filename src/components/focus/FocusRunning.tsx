import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useStore } from '@/store/useStore';
import { useT } from '@/i18n';
import { Button, cx } from '@/components/ui';
import { blocksOn, CHECK_EVERY_MS, CHECK_GRACE_MS, countedMs, dayKey, remainingMs } from '@/utils/focus';
import { formatAlarmTime } from '@/utils/time';
import { fmtClock, fmtLeft } from './format';
import { Ring } from './FocusToday';

const MIN = 60000;

/** Goals already announced this session, as "day:activityId", so a remount doesn't toast again. */
const announced = new Set<string>();

/** The running activity: block, break, free clock or paused. Re-renders every 250 ms. */
export function FocusRunning() {
  const t = useT();
  const f = useStore((s) => s.focus);
  const hour24 = useStore((s) => s.settings.hour24);
  const toast = useStore((s) => s.toast);
  const focusPause = useStore((s) => s.focusPause);
  const focusResume = useStore((s) => s.focusResume);
  const focusEndBlock = useStore((s) => s.focusEndBlock);
  const focusStartNextBlock = useStore((s) => s.focusStartNextBlock);
  const focusExtendBreak = useStore((s) => s.focusExtendBreak);
  const focusDone = useStore((s) => s.focusDone);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const id = window.setInterval(() => {
      const n = Date.now();
      const s = useStore.getState();
      const r = s.focus.run;
      // A block that ends on screen moves to its break now, not on the next app resume.
      const blockOver = r?.phase === 'focus' && r.phaseEndsAt !== null && n >= r.phaseEndsAt;
      // An unanswered free clock stops on screen too, so it never shows time that won't count.
      const noReply = r?.phase === 'free' && n >= r.lastCheckIn + CHECK_EVERY_MS + CHECK_GRACE_MS;
      if (blockOver || noReply) s.focusCatchUp();
      setNow(n);
    }, 250);
    return () => window.clearInterval(id);
  }, []);

  const run = f.run;
  const a = run ? f.activities.find((x) => x.id === run.activityId) : undefined;
  const day = dayKey(now, f.dayStartHour);
  const counted = a ? countedMs(f, a.id, day, now) : 0;
  const left = a ? remainingMs(a, counted) : 0;
  const goalMet = a?.type === 'goal' && left <= 0;

  // Toast the moment a goal is first met while watching, once per activity per day.
  const wasMet = useRef<boolean | null>(null);
  useEffect(() => {
    const was = wasMet.current;
    wasMet.current = goalMet;
    if (!a || !goalMet || was !== false) return;
    const key = `${day}:${a.id}`;
    if (announced.has(key)) return;
    announced.add(key);
    toast(t('focus.goalDone', { name: a.name }));
  }, [goalMet, a, day, toast, t]);

  if (!run) return null;
  if (!a) {
    // The activity is gone (e.g. storage edited by hand): still offer a way out.
    return (
      <div className="flex flex-col items-center gap-5 pt-2">
        <p className="text-sm text-muted">{t('focus.missing')}</p>
        <Button size="lg" onClick={focusDone}>{t('focus.stop')}</Button>
      </div>
    );
  }

  const target = a.dailyMinutes * MIN;
  const clockAt = (ts: number) => {
    const d = new Date(ts);
    return formatAlarmTime(d.getHours(), d.getMinutes(), hour24);
  };
  const countUp = fmtClock(Math.floor(counted / 1000) * 1000);
  const nextBlock = blocksOn(f, day, a.id) + 1;
  const limitOver = a.type === 'limit' && left < 0;

  let title: string;
  let clock: string;
  let sub: string;
  let progress: number;
  let danger = false;
  let actions: ReactNode;

  if (run.phase === 'focus') {
    const rem = Math.max(0, (run.phaseEndsAt ?? now) - now);
    title = t('focus.blockN', { name: a.name, n: run.block });
    clock = fmtClock(rem);
    sub = t('focus.breakAt', { time: clockAt(run.phaseEndsAt ?? now) });
    progress = a.cycles ? rem / (a.cycles.focusMin * MIN) : 0;
    actions = (
      <>
        <Button size="lg" onClick={focusPause}>{t('focus.pause')}</Button>
        <Button size="lg" onClick={focusEndBlock}>{t('focus.endBlock')}</Button>
      </>
    );
  } else if (run.phase === 'break') {
    const ends = run.phaseEndsAt ?? now;
    const rem = ends - now;
    title = t('focus.break');
    clock = fmtClock(rem);
    danger = rem < 0;
    sub = danger ? t('focus.breakOver') : t('focus.nextAt', { time: clockAt(ends) });
    progress = danger ? 0 : rem / Math.max(1, ends - run.phaseStart);
    actions = (
      <div className="flex w-full flex-col gap-2.5">
        <Button variant="primary" size="lg" full onClick={focusStartNextBlock}>
          {t('focus.startBlock', { n: nextBlock, min: a.cycles?.focusMin ?? 0 })}
        </Button>
        <div className="flex justify-center gap-2.5">
          <Button size="lg" onClick={() => focusExtendBreak(5)}>{t('focus.moreBreak')}</Button>
          <Button size="lg" onClick={focusDone}>{t('focus.doneForNow')}</Button>
        </div>
      </div>
    );
  } else {
    const paused = run.phase === 'paused';
    title = paused ? t('focus.paused', { name: a.name }) : a.name;
    if (paused && run.pausedFrom === 'focus') {
      clock = fmtClock(run.pausedRemainingMs ?? 0);
      progress = a.cycles ? (run.pausedRemainingMs ?? 0) / (a.cycles.focusMin * MIN) : 0;
      sub = t('focus.blockN', { name: a.name, n: run.block });
    } else if (limitOver) {
      clock = fmtClock(left);
      danger = true;
      progress = 1;
      sub = t('focus.overLimitLong', { total: fmtLeft(target) });
    } else {
      clock = countUp;
      progress = target > 0 ? counted / target : 1;
      sub = a.type === 'goal'
        ? left > 0
          ? t('focus.leftOfGoal', { left: fmtLeft(left), total: fmtLeft(target) })
          : t('focus.doneToday')
        : t('focus.leftOfLimit', { left: fmtLeft(left), total: fmtLeft(target) });
    }
    actions = (
      <>
        {paused ? (
          <Button variant="primary" size="lg" onClick={focusResume}>{t('focus.resume')}</Button>
        ) : (
          <Button size="lg" onClick={focusPause}>{t('focus.pause')}</Button>
        )}
        <Button size="lg" onClick={focusDone}>{t('focus.stop')}</Button>
      </>
    );
  }

  const pct = target > 0 ? Math.min(100, (counted / target) * 100) : 100;

  return (
    <div className="flex flex-col items-center gap-5 pt-2">
      <h2 className="text-base font-medium text-muted">{title}</h2>
      <Ring size="lg" progress={progress} color={a.color} danger={danger}>
        <span className={cx('tnum block text-5xl font-light', danger && 'text-danger')} role="timer" aria-live="off">
          {clock}
        </span>
        <span className="mt-1 block text-sm text-muted">{sub}</span>
      </Ring>
      <div className="w-full max-w-64">
        <p className="text-center text-sm text-muted">
          {t('focus.todayOf', { done: fmtLeft(counted), total: fmtLeft(target) })}
        </p>
        <div className="mt-2 h-1.5 overflow-hidden rounded-pill bg-surface-2">
          <div
            className={cx('h-full rounded-pill', limitOver && 'bg-danger')}
            style={{ width: `${pct}%`, backgroundColor: limitOver ? undefined : a.color }}
          />
        </div>
      </div>
      <div className="flex w-full flex-wrap justify-center gap-2.5 pt-2">{actions}</div>
    </div>
  );
}
