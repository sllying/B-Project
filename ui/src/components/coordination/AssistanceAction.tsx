import { useRef, useState, type FormEvent, type ReactNode } from "react";
import type { CoordinationCommand } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import type { CoordinationProps } from "@/hooks/useCoordination";
import { journeyAnchor, type JourneyTarget } from "./WorkJourneyTarget";

type ActionProps = Pick<CoordinationProps, "run" | "pending"> & {
  version: number;
  label: string;
  target?: JourneyTarget;
  confirm?: string;
  blockedReason?: string;
  onClose?: () => void;
  command: (data: FormData) => CoordinationCommand | string;
  children: ReactNode;
};

/** Keep the draft in this card only. Never silently submit against a later version. */
export function AssistanceAction({
  version, label, target, confirm, blockedReason, onClose, command, children, run, pending,
}: ActionProps) {
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const changed = openedAt !== version;
  const anchor = journeyAnchor(pending || blockedReason || (openedAt !== null && changed) ? undefined : target);

  if (openedAt === null) {
    return (
      <Button {...anchor} type="button" size="sm" variant="outline" disabled={pending} onClick={() => setOpenedAt(version)}>
        {label}
      </Button>
    );
  }

  function close() {
    setError("");
    setOpenedAt(null);
    onClose?.();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || submitting.current || changed || blockedReason) return;
    const result = command(new FormData(event.currentTarget));
    if (typeof result === "string") {
      setError(result);
      return;
    }
    setError("");
    submitting.current = true;
    try {
      if (await run(result)) close();
    } finally {
      submitting.current = false;
    }
  }

  return (
    <form className="w-full min-w-0" autoComplete="off" onSubmit={submit}>
      <fieldset {...anchor} disabled={pending} className="grid min-w-0 gap-3 rounded-md bg-muted/50 p-3 text-sm">
        <legend className="sr-only">{label}</legend>
        {children}
        {blockedReason ? <p role="status">{blockedReason}</p>
          : error && <p role="alert" className="text-destructive">{error}</p>}
        {changed && (
          <p role="alert">任务已从版本 {openedAt} 更新到 {version}。请重新核对办理人、行和凭据，再确认草稿。</p>
        )}
        <div className="flex items-center justify-between gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={close}>取消</Button>
          {changed ? (
            <Button key="review" type="button" size="sm" variant="outline" onClick={() => setOpenedAt(version)}>
              已核对新版本
            </Button>
          ) : (
            <Button key="submit" type="submit" size="sm" disabled={!!blockedReason}>{confirm ?? label}</Button>
          )}
        </div>
      </fieldset>
    </form>
  );
}
