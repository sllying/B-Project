import { useState } from "react";
import {
  ASSISTANT_DIRECTORY, ASSISTANT_FILE_NAME, ASSISTANT_PROHIBITED, ASSISTANT_RETURN_FORMAT, ASSISTANT_TEMPLATES,
  assistantSelectionSchema, type AssistantHandoffBoard, type AssistantSelection,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import type { HandoffControls } from "@/hooks/useAssistantHandoffs";
import { conflicts, duplicate, type Detail } from "./policy";

export function Scope({ selection }: { selection: AssistantSelection }) {
  const template = ASSISTANT_TEMPLATES[selection.template];
  const options: Readonly<Record<string, string>> = template.checks;
  return (
    <div className="grid min-w-0 gap-2 rounded-md bg-muted p-3">
      <h4 className="font-medium">{template.title}</h4>
      <p>{template.task}</p>
      <ul className="grid list-disc gap-1 pl-5">
        {selection.checks.map(key => <li key={key}>{options[key]}</li>)}
      </ul>
      <p>验收口径 · {template.acceptance}</p>
      <p>只允许一个文本候选 <code>{ASSISTANT_DIRECTORY}/{ASSISTANT_FILE_NAME}</code></p>
      <p>JSON 的 <code>fileName</code> 固定为 <code>{ASSISTANT_FILE_NAME}</code>。正文、差异和证据只写中英文、数字和常用标点。
        请勿写文件名或后缀（如 <code>{ASSISTANT_FILE_NAME}</code>、<code>.csv</code>）、等号（<code>=</code>）、路径或链接。
        可写“CSV 文件”或“等于”。</p>
      <ul className="grid list-disc gap-1 pl-5">
        {ASSISTANT_PROHIBITED.map(rule => <li key={rule}>{rule}</li>)}
      </ul>
      <details>
        <summary className="cursor-pointer">查看 JSON 回传格式</summary>
        <pre className="whitespace-pre-wrap wrap-anywhere">{ASSISTANT_RETURN_FORMAT}</pre>
      </details>
    </div>
  );
}

export function IssuePackage({ card, board, controls }: {
  card: Detail; board: AssistantHandoffBoard; controls: HandoffControls;
}) {
  const [editing, setEditing] = useState(false);
  const [template, setTemplate] = useState<AssistantSelection["template"]>("csv_import");
  const [checks, setChecks] = useState<string[]>([]);
  const [duration, setDuration] = useState("30");
  const [authorized, setAuthorized] = useState(false);
  const selection = assistantSelectionSchema.safeParse({ template, checks }).data;
  const ttlMinutes = Number(duration);
  const valid = Number.isInteger(ttlMinutes) && ttlMinutes >= 1 && ttlMinutes <= 60;
  const command = selection && {
    action: "issue" as const, issueId: card.issueId, expectedVersion: card.version, selection, ttlMinutes,
  };
  const existing = command && (duplicate(board, card.issueId, command.selection) || conflicts(controls.waiting, command));

  if (!editing) return (
    <div><Button type="button" variant="outline" disabled={controls.blocked} onClick={() => setEditing(true)}>
      准备匿名任务包
    </Button></div>
  );

  return (
    <section aria-label="签发匿名任务包" className="grid min-w-0 gap-3">
      <div className="flex flex-wrap gap-3">
        <label className="grid min-w-0 gap-1">
          任务模板
          <NativeSelect className="h-10 text-base md:text-sm" value={template} onChange={event => {
            setTemplate(event.target.value as AssistantSelection["template"]);
            setChecks([]);
            setAuthorized(false);
          }}>
            {Object.entries(ASSISTANT_TEMPLATES).map(([id, option]) =>
              <option key={id} value={id}>{option.title}</option>)}
          </NativeSelect>
        </label>
        <label className="grid gap-1">
          有效分钟数（1 至 60）
          <Input className="h-10" type="number" min={1} max={60} step={1} value={duration} aria-invalid={!valid}
            onChange={event => { setDuration(event.target.value); setAuthorized(false); }} />
        </label>
      </div>
      <fieldset className="grid min-w-0 gap-2">
        <legend className="font-medium">选择检查项（至少一项）</legend>
        {Object.entries(ASSISTANT_TEMPLATES[template].checks).map(([id, label]) => (
          <label key={id} className="flex items-start gap-2">
            <Checkbox checked={checks.includes(id)} onCheckedChange={value => {
              setChecks(value === true ? [...checks, id] : checks.filter(check => check !== id));
              setAuthorized(false);
            }} />
            {label}
          </label>
        ))}
      </fieldset>
      {selection && <>
        <h3 className="font-medium">待授权范围</h3>
        <Scope selection={selection} />
        <p>另含随机委派号、包版本、所选模板和检查项编号、到期时间及摘要。无公司、个人或任务资料。
          有效期从签发起算，最迟随卡片、授权或本次登录到期。</p>
        {existing ? <p role="status">相同范围已有待处理的任务包或回执，请先核对记录。可撤回旧包或等待到期。</p> :
          <label className="flex items-start gap-2">
            <Checkbox checked={authorized} onCheckedChange={value => setAuthorized(value === true)} />
            我本人授权签发以上范围，自行选择助手并承担费用。我会手动下载，已下载的副本无法远程收回。
          </label>}
      </>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" onClick={() => { setAuthorized(false); setEditing(false); }}>取消</Button>
        <Button type="button" disabled={controls.blocked || !command || !!existing || !valid || !authorized}
          onClick={() => { if (command && authorized && valid && !existing) void controls.run(command); }}>
          本人授权签发
        </Button>
      </div>
    </section>
  );
}
