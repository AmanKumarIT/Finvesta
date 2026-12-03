import * as React from "react"
import { cva } from "class-variance-authority";
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-lg text-sm font-semibold tracking-[-0.005em] whitespace-nowrap transition-[background-color,border-color,color,box-shadow,filter,transform] duration-150 ease-out outline-none active:translate-y-px select-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-gold-metal text-primary-foreground shadow-gold hover:brightness-[1.08] active:brightness-95",
        destructive:
          "border border-danger/30 bg-danger-soft text-danger hover:bg-danger/20 focus-visible:ring-danger/30",
        // "destructive-solid": "bg-danger text-white hover:bg-danger/90",
        "destructive-solid": "bg-danger text-white hover:bg-danger/90",
        outline:
          "border border-border-strong bg-transparent text-foreground hover:border-border-gold hover:bg-accent",
        secondary:
          "border border-border bg-elevated text-foreground shadow-[0_1px_0_0_rgb(255_255_255/0.9)_inset] hover:border-border-strong hover:bg-overlay",
        ghost:
          "text-muted-foreground hover:bg-accent hover:text-foreground",
        soft: "border border-primary/15 bg-primary-soft text-primary hover:border-primary/30 hover:bg-primary/20",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-(--control-h) px-4 has-[>svg]:px-3.5",
        xs: "h-6 gap-1 rounded-md px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 rounded-md px-3 text-xs has-[>svg]:px-2.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-11 rounded-xl px-6 text-sm has-[>svg]:px-5",
        icon: "size-(--control-h)",
        "icon-xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        "icon-lg": "size-11",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
