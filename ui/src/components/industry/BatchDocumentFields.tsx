import type { IndustryDocument, QuoteEvidence } from "@paperclipai/shared";
import { Input } from "@/components/ui/input";

export function emptyDocument(): IndustryDocument {
  return { system: "", number: "", position: "", evidence: { source: "", version: "" } };
}

type Fields<T> = {
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  label?: string;
};

export function BatchEvidenceFields({ value, onChange, disabled, label = "凭证" }: Fields<QuoteEvidence>) {
  return <div className="grid min-w-0 gap-2 @lg:grid-cols-3">
    <label className="grid min-w-0 gap-1 @lg:col-span-2">
      {label}来源编号
      <Input value={value.source} autoComplete="off" disabled={disabled} required
        onChange={event => onChange({ ...value, source: event.target.value })} />
    </label>
    <label className="grid min-w-0 gap-1">
      {label}版本
      <Input value={value.version} autoComplete="off" disabled={disabled} required
        onChange={event => onChange({ ...value, version: event.target.value })} />
    </label>
  </div>;
}

export function BatchDocumentFields({ value, onChange, disabled, label = "外部" }: Fields<IndustryDocument>) {
  return <div className="grid min-w-0 gap-2">
    <div className="grid min-w-0 gap-2 @lg:grid-cols-3">
      {([["system", "系统代号"], ["number", "单号"], ["position", "行位"]] as const).map(([field, title]) =>
        <label key={field} className="grid min-w-0 gap-1">
          {label}{title}
          <Input value={value[field]} autoComplete="off" disabled={disabled} required className="font-mono"
            onChange={event => onChange({ ...value, [field]: event.target.value })} />
        </label>)}
    </div>
    <BatchEvidenceFields label={label + "凭证"} value={value.evidence} disabled={disabled}
      onChange={evidence => onChange({ ...value, evidence })} />
  </div>;
}
