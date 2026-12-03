import * as React from "react"
import { cn } from "@/lib/utils"

// Adapted from shadcn/ui Card. `variant` picks the surface level.
function Card({ className, variant = "default", ...props }) {
  return (
    <div
      data-slot="card"
      data-variant={variant}
      className={cn(
        "flex min-w-0 flex-col text-card-foreground",
        variant === "default" && "surface",
        variant === "elevated" && "surface-elevated",
        variant === "hero" && "surface-hero",
        variant === "inset" && "rounded-xl border border-border bg-inset",
        className
      )}
      {...props}
    />
  )
}

function CardHeader({ className, ...props }) {
  return (
    <div
      data-slot="card-header"
      className={cn(
        "flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-5 pt-5 sm:px-6 sm:pt-6",
        className
      )}
      {...props}
    />
  )
}

function CardTitle({ className, as: Comp = "h3", ...props }) {
  return (
    <Comp
      data-slot="card-title"
      className={cn("text-base leading-snug font-semibold tracking-tight text-foreground", className)}
      {...props}
    />
  )
}

function CardDescription({ className, ...props }) {
  return (
    <p data-slot="card-description" className={cn("text-sm text-muted-foreground", className)} {...props} />
  )
}

function CardAction({ className, ...props }) {
  return <div data-slot="card-action" className={cn("flex shrink-0 items-center gap-2", className)} {...props} />
}

function CardContent({ className, ...props }) {
  return <div data-slot="card-content" className={cn("px-5 py-5 sm:px-6", className)} {...props} />
}

function CardFooter({ className, ...props }) {
  return (
    <div
      data-slot="card-footer"
      className={cn("flex items-center gap-2 border-t border-border px-5 py-3.5 sm:px-6", className)}
      {...props}
    />
  )
}

export { Card, CardHeader, CardTitle, CardDescription, CardAction, CardContent, CardFooter }
