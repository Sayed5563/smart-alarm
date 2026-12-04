import { useStore } from '@/store/useStore';
import { useT } from '@/i18n';
import { countedMs, dayKey, targetFor } from '@/utils/focus';

const MIN = 60000;
const DAYS = 7;

/** Day keys for the last 7 days, oldest first, ending at `today` ('YYYY-MM-DD'). */
function lastDays(today: string): string[] {
  const [y, m, d] = today.split('-').map(Number);
  const out: string[] = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    const x = new Date(y, m - 1, d - i);
    out.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`);
  }
  return out;
}

/** The last 7 days per activity. Filled: goal met, or limit kept. Past days use the target they had. */
export function WeekDots() {
  const t = useT();
  const f = useStore((s) => s.focus);
  const now = Date.now();
  const today = dayKey(now, f.dayStartHour);
  const days = lastDays(today);
  const active = f.activities.filter((a) => !a.archived);
  if (active.length === 0) return null;

  return (
    <section aria-labelledby="week-dots-title" className="rounded-card bg-tile p-4">
      <h2 id="week-dots-title" className="mb-3 text-sm font-medium text-muted">
        {t('focus.weekTitle')}
      </h2>
      <ul className="space-y-2.5">
        {active.map((a) => {
          const first = dayKey(a.createdAt, f.dayStartHour);
          const cells = days.map((day) => {
            if (day < first) return { day, shown: false, filled: false };
            const target = (day === today ? a.dailyMinutes : targetFor(f, a.id, day)) * MIN;
            const counted = countedMs(f, a.id, day, now);
            return { day, shown: true, filled: a.type === 'goal' ? counted >= target : counted <= target };
          });
          const n = cells.filter((c) => c.filled).length;
          return (
            <li
              key={a.id}
              role="img"
              aria-label={t(a.type === 'goal' ? 'focus.weekMet' : 'focus.weekKept', { name: a.name, n })}
              className="flex items-center gap-3"
            >
              <span className="min-w-0 flex-1 truncate text-sm" aria-hidden="true">
                {a.name}
              </span>
              <span className="flex gap-1.5" aria-hidden="true">
                {cells.map((c) => (
                  <span
                    key={c.day}
                    className="h-3 w-3 rounded-full border"
                    style={
                      !c.shown
                        ? { borderColor: 'transparent' }
                        : c.filled
                          ? { backgroundColor: a.color, borderColor: a.color }
                          : { borderColor: a.color, opacity: 0.45 }
                    }
                  />
                ))}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
