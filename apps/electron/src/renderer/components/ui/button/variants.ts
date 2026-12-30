import type { VariantProps } from "class-variance-authority";
import { cva } from "class-variance-authority";
import { focusStyles } from "../styles";

const styledButtonVariants = cva(
  `inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-[var(--ui-radius-control)] border-0 font-ui text-ui-body font-medium tracking-normal transition-colors duration-150 disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 ${focusStyles}`,
  {
    variants: {
      variant: {
        custom: "ui-action",
        default:
          "bg-ui-primary text-primary-foreground hover:bg-(--ui-primary-hover) active:bg-(--ui-primary-pressed)",
        destructive:
          "bg-destructive/10 text-(--app-danger) hover:bg-destructive/15 active:bg-destructive/20",
        outline:
          "bg-ui-field text-ui-ink hover:bg-ui-field-hover active:bg-ui-field-hover",
        secondary: "bg-ui-field text-ui-ink hover:bg-ui-field-hover",
        card: "border border-ui-stroke bg-ui-surface text-ui-ink hover:border-ui-check-border/30",
        ghost:
          "bg-transparent text-ui-muted hover:bg-ui-field hover:text-ui-ink",
        link: "text-ui-accent underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 gap-2 px-3.5 py-2",
        inline: "h-auto min-h-0 gap-0 rounded-none p-0 font-normal",
        row: "font-normal h-auto min-h-8 gap-2 px-3 py-2 whitespace-normal text-left justify-start",
        window: "size-3 gap-0 rounded-full p-0 text-[10px]",
        xs: "h-7 gap-1.5 rounded-[var(--ui-radius-sm)] px-2.5 py-[5px] text-ui-caption [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 rounded-[var(--ui-radius-sm)] px-3 py-1.5",
        lg: "h-10 gap-2 px-4 py-2.5 text-ui-section",
        icon: "size-9 gap-0 p-0",
        "icon-xs":
          "size-7 gap-0 rounded-[var(--ui-radius-sm)] p-0 [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8 gap-0 p-0",
        "icon-lg": "size-10 gap-0 p-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);
export type ButtonVariants = VariantProps<typeof styledButtonVariants>;

export function buttonVariants(props?: ButtonVariants) {
  return props?.variant === "custom"
    ? "ui-action"
    : styledButtonVariants(props);
}
