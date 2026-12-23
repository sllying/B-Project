import type { SVGProps } from "react";

interface PaperclipLockupProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  decorative?: boolean;
  title?: string;
}

interface PaperclipMarkProps extends PaperclipLockupProps {
  animated?: boolean;
}

// Keep the two paths aligned with the pre-React splash and public SVGs.
function WorkspaceLogo({
  decorative = false,
  title = "B-Project",
  animated = false,
  wordmark = false,
  ...rest
}: PaperclipMarkProps & { wordmark?: boolean }) {
  return (
    <svg
      {...rest}
      viewBox={wordmark ? "0 0 160 32" : "0 0 32 32"}
      fill="currentColor"
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : title}
      focusable="false"
    >
      <path d="M4 3H17C23 3 26 6 26 10.5C26 12.6 25.2 14.3 23.5 15.6C26.6 16.8 28 19.2 28 22C28 26.3 24.5 29 18.5 29H4V23.5H18.5C21.2 23.5 22.2 22.6 22.2 21C22.2 19.4 21.2 18.5 18.5 18.5H13V13H17C19.2 13 20.2 12.3 20.2 10.8C20.2 9.3 19.2 8.5 17 8.5H4Z" />
      <path
        d="M4 11H10V21H4Z"
        fill="color-mix(in srgb, var(--agent-10b) 75%, currentColor)"
        className={animated ? "motion-safe:animate-pulse" : undefined}
      />
      {wordmark && (
        <text x="39" y="24" fontFamily="inherit" fontSize="23" fontWeight="680" letterSpacing="-0.6">
          B-Project
        </text>
      )}
    </svg>
  );
}

export function PaperclipLockup(props: PaperclipLockupProps) {
  return <WorkspaceLogo {...props} wordmark />;
}

export function PaperclipMark(props: PaperclipMarkProps) {
  return <WorkspaceLogo {...props} />;
}
