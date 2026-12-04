import { useState } from 'react';
import { useStore } from '@/store/useStore';
import { useT } from '@/i18n';
import { Button, ConfirmDialog, Field, Segmented, Sheet, Toggle, cx } from '@/components/ui';
import { newId } from '@/utils/id';
import type { FocusActivity, FocusCycles } from '@/types';
import { fmtLeft } from './format';

export const SWATCHES = ['#e07a36', '#35b96b', '#6b8bd6', '#c8579a', '#9b6fd0', '#d6b43c'];
const STEP = 15;
const MIN_DAILY = 15;
const MAX_DAILY = 12 * 60;
const DEFAULT_CYCLES: FocusCycles = { focusMin: 50, breakMin: 10, longBreakMin: 20, longEvery: 4 };

function Stepper({
  value,
  step,
  min,
  max,
  format,
  less,
  more,
  onChange,
  label,
}: {
  value: number;
  step: number;
  min: number;
  max: number;
  format: (n: number) => string;
  less: string;
  more: string;
  onChange: (n: number) => void;
  label: string;
}) {
  const btn =
    'grid h-11 w-11 place-items-center rounded-full bg-surface-2 text-lg transition active:scale-[0.95] disabled:opacity-40';
  return (
    <div role="group" aria-label={label} className="flex items-center justify-between gap-3">
      <button type="button" aria-label={less} disabled={value <= min} onClick={() => onChange(Math.max(min, value - step))} className={btn}>
        <span aria-hidden="true">&minus;</span>
      </button>
      <span className="tnum min-w-[5rem] text-center text-lg font-semibold" aria-live="polite">
        {format(value)}
      </span>
      <button type="button" aria-label={more} disabled={value >= max} onClick={() => onChange(Math.min(max, value + step))} className={btn}>
        <span aria-hidden="true">+</span>
      </button>
    </div>
  );
}

function EditorForm({ activity, onClose }: { activity?: FocusActivity; onClose: () => void }) {
  const t = useT();
  const activities = useStore((s) => s.focus.activities);
  const save = useStore((s) => s.focusSaveActivity);
  const archive = useStore((s) => s.focusArchiveActivity);
  const [name, setName] = useState(activity?.name ?? '');
  const [color, setColor] = useState(
    activity?.color ?? SWATCHES.find((c) => !activities.some((a) => !a.archived && a.color === c)) ?? SWATCHES[0],
  );
  const [type, setType] = useState<'goal' | 'limit'>(activity?.type ?? 'goal');
  const [minutes, setMinutes] = useState(activity?.dailyMinutes ?? 60);
  const [cycles, setCycles] = useState<FocusCycles | null>(activity ? activity.cycles : null);
  const [confirming, setConfirming] = useState(false);
  const trimmed = name.trim();

  const submit = () => {
    if (!trimmed) return;
    save({
      id: activity?.id ?? newId(),
      name: trimmed,
      color,
      type,
      dailyMinutes: minutes,
      cycles,
      createdAt: activity?.createdAt ?? Date.now(),
      ...(activity?.archived ? { archived: true } : {}),
    });
    onClose();
  };

  return (
    <>
      <Sheet
        open
        onClose={onClose}
        title={t(activity ? 'focus.editActivity' : 'focus.newActivity')}
        footer={
          <div className="flex gap-3">
            {activity && (
              <Button variant="ghost" onClick={() => setConfirming(true)}>
                {t('common.delete')}
              </Button>
            )}
            <Button full disabled={!trimmed} onClick={submit}>
              {t('common.save')}
            </Button>
          </div>
        }
      >
        <div className="space-y-2">
          <Field label={t('focus.name')} htmlFor="focus-name">
            <input
              id="focus-name"
              value={name}
              maxLength={40}
              placeholder={t('focus.namePlaceholder')}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl border border-border bg-surface-2 px-3 py-2.5"
            />
          </Field>
          <Field label={t('focus.colour')}>
            <div role="radiogroup" aria-label={t('focus.colour')} className="flex gap-3">
              {SWATCHES.map((c, i) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={color === c}
                  aria-label={t('focus.swatch', { n: i + 1 })}
                  onClick={() => setColor(c)}
                  className={cx(
                    'grid h-11 w-11 place-items-center rounded-full border-2 transition',
                    color === c ? 'border-fg' : 'border-transparent',
                  )}
                >
                  <span className="h-7 w-7 rounded-full" style={{ backgroundColor: c }} />
                </button>
              ))}
            </div>
          </Field>
          <Field label={t('focus.kind')}>
            <Segmented
              value={type}
              onChange={setType}
              label={t('focus.kind')}
              options={[
                { value: 'goal', label: t('focus.kind.goal') },
                { value: 'limit', label: t('focus.kind.limit') },
              ]}
            />
          </Field>
          <Field label={t('focus.daily')}>
            <Stepper
              label={t('focus.daily')}
              value={minutes}
              step={STEP}
              min={MIN_DAILY}
              max={MAX_DAILY}
              format={(n) => fmtLeft(n * 60000)}
              less={t('focus.lessTime')}
              more={t('focus.moreTime')}
              onChange={setMinutes}
            />
          </Field>
          <div className="flex items-center justify-between gap-4 py-2.5">
            <div className="min-w-0">
              <div className="text-sm font-medium">{t('focus.cycles')}</div>
              <div className="mt-1 text-xs leading-relaxed text-muted">{t('focus.cyclesHint')}</div>
            </div>
            <Toggle checked={cycles !== null} onChange={(v) => setCycles(v ? DEFAULT_CYCLES : null)} label={t('focus.cycles')} />
          </div>
          {cycles && (
            <>
              <Field label={t('focus.blockMin')}>
                <Stepper
                  label={t('focus.blockMin')}
                  value={cycles.focusMin}
                  step={5}
                  min={5}
                  max={120}
                  format={(n) => t('focus.minutes', { n })}
                  less={t('focus.shorterBlock')}
                  more={t('focus.longerBlock')}
                  onChange={(n) => setCycles({ ...cycles, focusMin: n })}
                />
              </Field>
              <Field label={t('focus.breakMin')}>
                <Stepper
                  label={t('focus.breakMin')}
                  value={cycles.breakMin}
                  step={5}
                  min={5}
                  max={60}
                  format={(n) => t('focus.minutes', { n })}
                  less={t('focus.shorterBreak')}
                  more={t('focus.longerBreak')}
                  onChange={(n) => setCycles({ ...cycles, breakMin: n })}
                />
              </Field>
            </>
          )}
        </div>
      </Sheet>
      <ConfirmDialog
        open={confirming}
        danger
        title={t('focus.deleteTitle', { name: activity?.name ?? '' })}
        body={t('focus.deleteBody')}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          if (activity) archive(activity.id);
          setConfirming(false);
          onClose();
        }}
      />
    </>
  );
}

/** A sheet to add (no `activity`) or edit an activity. Delete archives it. */
export function ActivityEditor({
  activity,
  open,
  onClose,
}: {
  activity?: FocusActivity;
  open: boolean;
  onClose: () => void;
}) {
  if (!open) return null;
  return <EditorForm key={activity?.id ?? 'new'} activity={activity} onClose={onClose} />;
}
