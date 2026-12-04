const pad = (n: number) => String(n).padStart(2, '0');

/** "2h 50m", "40m", "5h". Negative (over a limit, past a goal) gets a "+". */
export function fmtLeft(ms: number): string {
  const total = Math.floor(Math.abs(ms) / 60000);
  const h = Math.floor(total / 60);
  const m = total % 60;
  const body = h === 0 ? `${m}m` : m === 0 ? `${h}h` : `${h}h ${m}m`;
  return ms < 0 && total > 0 ? `+${body}` : body;
}

/** "32:14", "1:02:05". Negative is overtime: "+3:20". A countdown rounds up so it never shows 0:00 early. */
export function fmtClock(ms: number): string {
  const total = ms >= 0 ? Math.ceil(ms / 1000) : Math.floor(-ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const body = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  return ms < 0 ? `+${body}` : body;
}
