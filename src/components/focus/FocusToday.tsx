import type { ReactNode } from 'react';
import { useStore } from '@/store/useStore';
import { useT } from '@/i18n';
import { Button, cx } from '@/components/ui';
import { blocksOn, countedMs, dayKey, remainingMs, streak } from '@/utils/focus';
import type { FocusActivity } from '@/types';
import { fmtLeft } from './format';

const MIN = 60000;

/** The timer's ring, in two sizes. `progress` 0..1; danger turns it red. */
export function Ring({
  size,
  progress,
  color,
  danger,
  children,
}: {
  size: 'sm' | 'lg';
  progress: number;
  color: string;
  danger?: boolean;
  children: ReactNode;
}) {
  const box = size === 'lg' ? 240 : 96;
  const r = size === 'lg' ? 108 : 40;
  const c = 2 * Math.PI * r;
  const p = Math.min(1, Math.max(0, progress));
  return (
    <div className={cx('relative grid shrink-0 place-items-center', size === 'lg' ? 'h-64 w-64' : 'h-24 w-24')}>
      <svg viewBox={`0 0 ${box} ${box}`} className="absolute inset-0 -rotate-90" aria-hidden="true">
        <circle
          cx={box / 2}
          cy={box / 2}
          r={r}
          fill="none"
          strokeWidth="8"
          className={danger ? 'stroke-danger/25' : 'stroke-surface-2'}
        />
        {p > 0 && (
          <circle
            cx={box / 2}
            cy={box / 2}
            r={r}
            fill="none"
            strokeWidth="8"
            strokeLinecap="round"
            className={danger ? 'stroke-danger' : undefined}
            stroke={danger ? undefined : color}
            strokeDasharray={c}
            strokeDashoffset={c * (1 - p)}
            style={{ transition: 'stroke-dashoffset 0.25s linear' }}
          />
        )}
      </svg>
      <div className="relative text-center">{children}</div>
    </div>
  );
}

function Name({ a, onEdit }: { a: FocusActivity; onEdit?: (id: string) => void }) {
  if (!onEdit) return <span className="font-semibold">{a.name}</span>;
  return (
    <button type="button" onClick={() => onEdit(a.id)} className="rounded-md text-left font-semibold">
      {a.name}
    </button>
  );
}

/** Today: a tile per activity with cycles (Study), a row per other activity, then "+ Add activity". */
export function FocusToday({
  onAddActivity,
  onEditActivity,
}: {
  onAddActivity?: () => void;
  onEditActivity?: (id: string) => void;
} = {}) {
  const t = useT();
  const f = useStore((s) => s.focus);
  const focusStart = useStore((s) => s.focusStart);
  const now = Date.now();
  const day = dayKey(now, f.dayStartHour);
  const active = f.activities.filter((a) => !a.archived);

  return (
    <div className="space-y-2.5">
      {active.map((a) => {
        const counted = countedMs(f, a.id, day, now);
        const left = remainingMs(a, counted);
        const target = a.dailyMinutes * MIN;
        const total = fmtLeft(target);

        if (a.cycles) {
          const blocks = blocksOn(f, day, a.id);
          // A goal is met at its target; a limit is only ever "over", in red, never "done".
          const met = a.type === 'goal' && left <= 0;
          const over = a.type === 'limit' && left < 0;
          const days = streak(f, a.id, day);
          return (
            <section key={a.id} className="rounded-card bg-tile p-4">
              <div className="flex items-center gap-4">
                <Ring size="sm" progress={target > 0 ? counted / target : 1} color={a.color} danger={over}>
                  <span className={cx('tnum block text-lg font-semibold leading-tight', over && 'text-danger')}>{fmtLeft(left)}</span>
                  <span className={cx('text-xs', over ? 'text-danger' : 'text-muted')}>
                    {over ? t('focus.over') : met ? t('focus.extra') : t('focus.left')}
                  </span>
                </Ring>
                <div className="min-w-0 flex-1">
                  <Name a={a} onEdit={onEditActivity} />
                  <p className="text-sm text-muted">
                    {t(blocks === 1 ? 'focus.ofGoalOne' : 'focus.ofGoal', { done: fmtLeft(counted), goal: total, n: blocks })}
                  </p>
                  {days >= 2 && <p className="mt-1 text-sm text-muted">{t('focus.streak', { n: days })}</p>}
                  {met && <p className="mt-1 text-sm font-semibold">{t('focus.doneToday')}</p>}
                  {over && <p className="mt-1 text-sm text-danger">{t('focus.overLimit', { over: fmtLeft(-left), total })}</p>}
                </div>
              </div>
              <Button
                variant={met ? 'secondary' : 'primary'}
                full
                className="mt-4"
                onClick={() => focusStart(a.id)}
              >
                {t('focus.startBlock', { n: blocks + 1, min: a.cycles.focusMin })}
              </Button>
            </section>
          );
        }

        const over = a.type === 'limit' ? left < 0 : left <= 0;
        const meta =
          a.type === 'goal'
            ? over
              ? -left < MIN
                ? t('focus.doneToday')
                : t('focus.overGoal', { extra: fmtLeft(left) })
              : t('focus.leftOfGoal', { left: fmtLeft(left), total })
            : over
              ? t('focus.overLimit', { over: fmtLeft(-left), total })
              : t('focus.leftOfLimit', { left: fmtLeft(left), total });
        const pct = target > 0 ? Math.min(100, (counted / target) * 100) : 100;
        const red = a.type === 'limit' && over;
        return (
          <section key={a.id} className="flex items-center gap-3 rounded-card bg-tile p-4">
            <span className="h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: a.color }} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <Name a={a} onEdit={onEditActivity} />
              <p className={cx('text-sm', red ? 'text-danger' : 'text-muted')}>{meta}</p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-pill bg-surface-2">
                <div
                  className={cx('h-full rounded-pill', red && 'bg-danger')}
                  style={{ width: `${pct}%`, backgroundColor: red ? undefined : a.color }}
                />
              </div>
            </div>
            <button
              type="button"
              aria-label={t('focus.startNamed', { name: a.name })}
              onClick={() => focusStart(a.id)}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-surface-2 text-fg transition active:scale-[0.95]"
            >
              <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden="true">
                <path d="M5 3.5v9l7.5-4.5z" fill="currentColor" />
              </svg>
            </button>
          </section>
        );
      })}

      <button
        type="button"
        onClick={() => onAddActivity?.()}
        className="h-12 w-full rounded-card text-sm font-medium text-muted transition hover:text-fg"
      >
        {t('focus.addActivity')}
      </button>
    </div>
  );
}
