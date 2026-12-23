import { useMemo, useState } from "react";
import type { CoordinationCard, CoordinationNote } from "@paperclipai/shared";
import { PrivateShare } from "@/components/coordination/PrivateShare";
import { Button } from "@/components/ui/button";
import { coordinationError, useBoardContent } from "@/hooks/useCoordination";
import { DraftFactReceipts } from "./DraftFactReceipts";
import {
  currentDetail, currentProposal, draftFactTargets, type FactOrigin, type FactWorkspace, type Proposal,
} from "./DraftFactScope";

export function useDraftFacts(workspace: FactWorkspace) {
  const { board, grant, scope, request } = workspace;
  const cards = useMemo(() => grant ? draftFactTargets(board, grant) : [], [board, grant]);
  const [active, setActive] = useState<symbol | null>(null);
  const [origin, setOrigin] = useState<FactOrigin>();
  const [receipt, setReceipt] = useState<Pick<FactOrigin, "scope" | "cardId" | "issueId">>();
  const waiting = request.waiting.find(attempt => attempt.input.action === "proposeFact");

  function renderNoteActions(note: CoordinationNote, disabled: boolean) {
    if (!grant || !scope || !cards.length || waiting || note.bindingId !== grant.id || note.agentId !== grant.agentId) {
      return null;
    }
    return <DraftFactAction key={JSON.stringify([note.id, note.conversationId, note.version])}
      active={active} open={setActive} note={note} disabled={disabled}
      workspace={workspace} scope={scope} cards={cards}
      submit={(input, selection) => {
        setOrigin(selection);
        return request.run(input, () => {
          setActive(null);
          setReceipt({ scope, cardId: selection.cardId, issueId: selection.issueId });
        });
      }} />;
  }

  const receipts = (waiting || cards.length > 0) && <DraftFactReceipts workspace={workspace} cards={cards}
    waiting={waiting} origin={origin} receipt={receipt} selectIssue={id => {
      const card = cards.find(item => item.issueId === id);
      setReceipt(card && scope ? { scope, cardId: card.id, issueId: card.issueId } : undefined);
    }} />;
  return { renderNoteActions, receipts };
}

function DraftFactAction({ active, open, note, disabled, ...props }: {
  active: symbol | null;
  open: (token: symbol | null) => void;
  note: CoordinationNote;
  disabled: boolean;
} & EditorProps) {
  // Only one editor can own the selection. Filtering a version out destroys
  // its token, so showing it again cannot restore an old preview or checkbox.
  const [token] = useState(() => Symbol());
  return active === token
    ? <DraftFactEditor {...props} note={note} disabled={disabled} onClose={() => open(null)} />
    : <Button type="button" className="justify-self-start" size="sm" variant="outline"
      disabled={disabled} onClick={() => open(token)}>提请核对</Button>;
}

type EditorProps = {
  workspace: FactWorkspace;
  scope: symbol;
  cards: CoordinationCard[];
  submit: (input: Proposal, selection: FactOrigin) => Promise<boolean>;
};

function DraftFactEditor({ workspace, cards, scope, note, disabled, submit, onClose }: EditorProps & {
  note: CoordinationNote;
  disabled: boolean;
  onClose: () => void;
}) {
  const { board, session } = workspace;
  const [selected, select] = useState<CoordinationCard>();
  const [error, setError] = useState("");
  const card = selected && cards.find(item => item.id === selected.id && item.issueId === selected.issueId
    && item.version === selected.version);
  const content = useBoardContent(session, board, card?.issueId ?? null, false);
  const detail = content.error ? null : currentDetail(card, content.detail);
  const pending = disabled || session.fetching || content.fetching;
  return <>
    {content.error && <p role="alert">{coordinationError(content.error)}</p>}
    {error && <p role="alert">{error}</p>}
    <PrivateShare board={board} note={note} cards={cards} detail={detail} pending={pending} onClose={onClose}
      selectIssue={id => {
        setError("");
        const next = cards.find(item => item.issueId === id);
        if (next && next.issueId === card?.issueId) session.refresh();
        select(next);
      }}
      run={async input => {
        if (pending || !card || !detail || input.action !== "proposeFact") return false;
        const selection = {
          scope, noteId: note.id, conversationId: note.conversationId, version: note.version,
          cardId: card.id, issueId: card.issueId,
        };
        if (!currentProposal(workspace, selection, input)) {
          setError("授权或版本已变化，请刷新后重新核对。");
          session.refresh();
          return false;
        }
        setError("");
        return submit(input, selection);
      }} />
  </>;
}
