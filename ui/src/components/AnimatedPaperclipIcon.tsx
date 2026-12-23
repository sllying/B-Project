import type { SVGProps } from "react";
import { cn } from "../lib/utils";
import { useBlockingPageGate } from "../hooks/usePageContentReady";
import { PaperclipMark } from "./PaperclipLockup";

export function AnimatedPaperclipIcon({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <PaperclipMark
      decorative
      animated
      className={cn("paperclip-thinking-icon", className)}
      {...props}
    />
  );
}

export function PaperclipLoading({ className }: { className?: string }) {
  // While a full-page loading state is on screen the page has not loaded.
  useBlockingPageGate();
  return (
    <div
      role="status"
      className={cn("flex min-h-dvh w-full items-center justify-center", className)}
    >
      <AnimatedPaperclipIcon className="size-14 text-foreground" />
      <span className="sr-only">正在加载 B-Project…</span>
    </div>
  );
}
