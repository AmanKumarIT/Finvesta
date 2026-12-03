export default function ChartShell({ title, description, children, right }) {
  return (
    <section className="surface min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 px-5 pt-5 sm:px-6 sm:pt-6">
        <div className="min-w-0">
          <h3 className="text-base font-semibold tracking-tight text-foreground">{title}</h3>
          {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {right}
      </div>
      <div className="px-3 pt-4 pb-5 sm:px-4">{children}</div>
    </section>
  );
}
