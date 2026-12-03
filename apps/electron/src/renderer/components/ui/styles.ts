// Shared flat appearance. Keyboard focus stays visible without a broad glow.
export const focusStyles =
  "outline-none focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ui-check-border/60 aria-invalid:outline-2 aria-invalid:outline-destructive motion-reduce:transition-none";

export const fieldStyles = `h-9 w-full min-w-0 rounded-[var(--ui-radius-control)] border-0 bg-ui-field px-3 py-2 font-ui text-ui-body font-normal tracking-normal text-ui-ink placeholder:text-ui-muted selection:bg-ui-primary/15 selection:text-ui-ink transition-colors duration-150 hover:bg-ui-field-hover disabled:cursor-not-allowed disabled:opacity-50 ${focusStyles}`;

export const floatingStyles =
  "rounded-[var(--ui-radius-panel)] border border-solid border-ui-stroke bg-ui-floating font-ui text-ui-body font-normal tracking-normal text-ui-ink shadow-(--ui-shadow-floating) outline-none motion-reduce:animate-none";
