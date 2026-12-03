/**
 * Tooltip panel shared by every chart. Callers pass already-formatted values
 * so each chart's money formatting is unchanged.
 * rows: [{ label, value, color }]
 */
export default function ChartTooltipPanel({ title, rows }) {
  return (
    <div className="min-w-[9rem] rounded-xl border border-border-strong bg-overlay/95 px-3 py-2.5 shadow-overlay backdrop-blur-sm">
      {title ? <p className="mb-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">{title}</p> : null}
      <div className="space-y-1">
        {rows.map((r, i) => (
          <div key={i} className="flex items-center justify-between gap-4 text-xs">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              {r.color ? <span className="size-2 rounded-full" style={{ background: r.color }} aria-hidden="true" /> : null}
              {r.label}
            </span>
            <span className="num font-semibold text-foreground">{r.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Legend under a chart: swatch + text (+ optional value), never colour alone. */
export function ChartLegend({ items }) {
  return (
    <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 px-2">
      {items.map((it) => (
        <li key={it.label} className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="size-2.5 rounded-sm" style={{ background: it.color }} aria-hidden="true" />
          {it.label}
          {it.value != null ? <span className="num font-semibold text-foreground">{it.value}</span> : null}
        </li>
      ))}
    </ul>
  );
}
