import type { QuoteCommand, QuoteEvidence, QuoteLine, QuotePricing } from "@paperclipai/shared";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { formatCents, formatNumber } from "@/lib/utils";

export function field(data: FormData, name: string) {
  return String(data.get(name) ?? "").trim();
}

export function evidence(data: FormData, name = "evidence"): QuoteEvidence {
  return { source: field(data, name), version: field(data, name + "Version") };
}

export function EvidenceFields({ label, name = "evidence" }: { label: string; name?: string }) {
  return (
    <div className="grid gap-2 @lg:grid-cols-3">
      <label className="grid gap-1 @lg:col-span-2">
        {label}来源
        <Input required name={name} maxLength={500} placeholder="文件名、页码或引用编号" />
      </label>
      <label className="grid gap-1">
        {label}版本
        <Input required name={name + "Version"} maxLength={120} />
      </label>
    </div>
  );
}

export function Evidence({ value }: { value: QuoteEvidence }) {
  return <span className="break-all">{value.source} · 版本 <span className="font-mono">{value.version}</span></span>;
}

const moneyFields = [
  ["base", "裸价 / 单位"],
  ["packaging", "包装费 / 单位"],
  ["freight", "整票运费"],
  ["previous", "原到仓单价（选填）"],
] as const;

export function PricingFields({ quantity, unit }: { quantity: number; unit: string }) {
  return (
    <>
      <p className="text-muted-foreground">
        按本批 <strong className="text-foreground">{formatNumber(quantity)} {unit}</strong> 核算，金额单位为人民币元，最多两位小数。
        改量后须重新取得阶梯价和整票运费凭据。
      </p>
      <div className="grid gap-2 @lg:grid-cols-2 @3xl:grid-cols-4">
        {moneyFields.map(([name, label]) => (
          <label key={name} className="grid min-w-0 gap-1">
            {label}
            <Input required={name !== "previous"} name={name} inputMode="decimal" maxLength={14} className="font-mono" />
          </label>
        ))}
      </div>
      <div className="grid gap-2 @lg:grid-cols-2">
        <label className="grid min-w-0 gap-1">
          起订量（{unit}）
          <Input required name="minimumQuantity" inputMode="numeric" maxLength={10} />
        </label>
        <label className="grid min-w-0 gap-1">
          报价有效至（本地时间）
          <Input required name="validUntil" type="datetime-local" />
        </label>
      </div>
      <label className="grid gap-1">
        核价口径
        <Input required name="basis" maxLength={1000} placeholder="规格、包装、税费、交期及到货地点等" />
      </label>
      <EvidenceFields label="报价" />
      <EvidenceFields name="tier" label="阶梯价" />
      <EvidenceFields name="freightProof" label="整票运费" />
      <label className="flex items-start gap-2">
        <Checkbox required name="comparable" className="mt-0.5" />
        已核对同款、可供、可比，阶梯价与整票运费均适用于本次数量
      </label>
    </>
  );
}

// Parse decimal text directly into integer fen. Only the server computes the landed price.
function toCents(value: string) {
  const match = /^(\d{1,11})(?:\.(\d{1,2}))?$/.exec(value);
  return match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : NaN;
}

export function priceCommand(
  line: Pick<QuoteLine, "id" | "version" | "quantity">,
  data: FormData,
): Extract<QuoteCommand, { action: "price" }> | string {
  const { id: lineId, version, quantity } = line;
  const minimum = field(data, "minimumQuantity");
  if (!quantity || !/^\d+$/.test(minimum) || Number(minimum) < 1 || Number(minimum) > quantity) {
    return "起订量须为正整数，且不能超过本次需求量。";
  }
  const until = new Date(field(data, "validUntil"));
  if (!(until.getTime() > Date.now())) return "请填写仍然有效的报价截止时间。";
  if (!data.has("comparable")) return "请先确认同款、可供、可比及本次数量。";

  const baseCents = toCents(field(data, "base"));
  const packagingCents = toCents(field(data, "packaging"));
  const freightCents = toCents(field(data, "freight"));
  const previous = field(data, "previous");
  const previousUnitCents = previous ? toCents(previous) : null;
  if (!baseCents || ![baseCents, packagingCents, freightCents, previousUnitCents ?? 0].every(Number.isSafeInteger)) {
    return "请以元填写非负金额，最多两位小数。裸价必须大于零。";
  }
  return {
    action: "price", lineId, version, quantity,
    minimumQuantity: Number(minimum), validUntil: until.toISOString(), comparable: true,
    baseCents, packagingCents, freightCents, previousUnitCents,
    basis: field(data, "basis"), evidence: evidence(data),
    tierEvidence: evidence(data, "tier"), freightEvidence: evidence(data, "freightProof"),
  };
}

export function PricingDetails({ pricing, unit }: { pricing: QuotePricing; unit: string }) {
  const { landedUnitCents, previousUnitCents, quantity } = pricing;
  const unitDifference = previousUnitCents === null ? null : landedUnitCents - previousUnitCents;
  const lotDifference = unitDifference === null ? null : unitDifference * quantity;
  return (
    <div className="grid gap-2 break-all rounded-md bg-muted/50 p-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <strong>到仓单价 <span className="font-mono">{formatCents(landedUnitCents, "CNY")}</span> / {unit}</strong>
        {previousUnitCents !== null && unitDifference !== null && (
          <span>
            原单价 <span className="font-mono">{formatCents(previousUnitCents, "CNY")}</span>
            {" · "}单价差 <span className="font-mono">{formatCents(unitDifference, "CNY")}</span>
            {lotDifference !== null && Number.isSafeInteger(lotDifference) && (
              <> · 本批单价差合计 <span className="font-mono">{formatCents(lotDifference, "CNY")}</span></>
            )}
          </span>
        )}
      </div>
      <p className="font-mono">
        裸价 {formatCents(pricing.baseCents, "CNY")} + 包装费 {formatCents(pricing.packagingCents, "CNY")}
        {" + "}整票运费 {formatCents(pricing.freightCents, "CNY")} ÷ {formatNumber(quantity)} {unit}
      </p>
      <p>起订量 {formatNumber(pricing.minimumQuantity)} {unit} · {pricing.basis}</p>
      <div className="grid gap-1 text-muted-foreground">
        <p>报价凭据　<Evidence value={pricing.evidence} /></p>
        <p>阶梯价　<Evidence value={pricing.tierEvidence} /></p>
        <p>整票运费　<Evidence value={pricing.freightEvidence} /></p>
      </div>
    </div>
  );
}
