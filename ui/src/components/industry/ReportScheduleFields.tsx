import { useMemo } from "react";
import type { IndustrySchedule } from "@paperclipai/shared";
import { toDateTimeLocalValue } from "@/components/issue-properties/helpers";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { reportZone } from "./report-model";

export const defaultReportSchedule: IndustrySchedule = {
  weekday: 5, hour: 17, minute: 0, timeZone: "Asia/Shanghai",
  template: "outstanding", escalateAfterHours: 24, endsAt: "",
};

const days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const templates = { outstanding: "未交订单跟进", quality: "到料质量核对" };
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function clock({ hour, minute }: IndustrySchedule) {
  return hour < 0 || minute < 0 ? "" : [hour, minute].map(n => String(n).padStart(2, "0")).join(":");
}

export function ReportScheduleSummary({ schedule }: { schedule: IndustrySchedule }) {
  return <div className="grid gap-1 text-sm wrap-anywhere">
    <p>{templates[schedule.template]} · 每{days[schedule.weekday]} <span className="font-mono">{clock(schedule)} {schedule.timeZone}</span> 截止</p>
    <p className="text-xs text-muted-foreground">
      跟进至 <time className="font-mono" dateTime={schedule.endsAt}>
        {formatMonitorAbsoluteFull(schedule.endsAt, { timeZone: reportZone(schedule.timeZone), locale: "zh-CN" })}
      </time> · 截止与最近提交或退回取较晚时间，{schedule.escalateAfterHours} 小时后提示升级
    </p>
  </div>;
}

export function ReportScheduleFields({ value, onChange, disabled }: {
  value: IndustrySchedule;
  onChange: (value: IndustrySchedule) => void;
  disabled?: boolean;
}) {
  const update = (patch: Partial<IndustrySchedule>) => onChange({ ...value, ...patch });
  const zoneOptions = useMemo(() => {
    const zones = new Set([defaultReportSchedule.timeZone, localZone, "UTC", ...(Intl.supportedValuesOf?.("timeZone") ?? [])]);
    zones.add(value.timeZone);
    return Array.from(zones, zone => <option key={zone}>{zone}</option>);
  }, [value.timeZone]);
  const ready = value.endsAt && value.escalateAfterHours >= 0 && value.escalateAfterHours <= 168 && clock(value);
  return <fieldset disabled={disabled} className="@container grid min-w-0 gap-2">
    <legend className="font-medium">每周管理回执</legend>
    <div className="grid min-w-0 gap-3 @lg:grid-cols-2 @3xl:grid-cols-3">
      <label className="grid min-w-0 gap-1">
        回执模板
        <NativeSelect className="min-w-0 text-base md:text-sm" value={value.template}
          onChange={event => update({ template: event.target.value as IndustrySchedule["template"] })}>
          <option value="outstanding">{templates.outstanding}</option>
          <option value="quality">{templates.quality}</option>
        </NativeSelect>
      </label>
      <label className="grid min-w-0 gap-1">
        每周截止日
        <NativeSelect className="min-w-0 text-base md:text-sm" value={value.weekday}
          onChange={event => update({ weekday: Number(event.target.value) })}>
          {days.map((day, i) => <option key={day} value={i}>{day}</option>)}
        </NativeSelect>
      </label>
      <label className="grid min-w-0 gap-1">
        截止时间
        <Input type="time" required value={clock(value)} onChange={event => {
          const time = event.target.value;
          const [hour, minute] = time ? time.split(":").map(Number) : [-1, -1];
          update({ hour, minute });
        }} />
      </label>
      <label className="grid min-w-0 gap-1">
        截止时区
        <NativeSelect className="min-w-0 text-base md:text-sm" value={value.timeZone}
          onChange={event => update({ timeZone: event.target.value })}>
          {zoneOptions}
        </NativeSelect>
      </label>
      <label className="grid min-w-0 gap-1">
        升级等待小时数（0–168）
        <Input type="number" min={0} max={168} step={1} required
          value={value.escalateAfterHours < 0 ? "" : value.escalateAfterHours}
          onChange={event => update({ escalateAfterHours: event.target.value === "" ? -1 : event.target.valueAsNumber })} />
      </label>
      <label className="grid min-w-0 gap-1 wrap-anywhere">
        跟进至（设备时区 {localZone}）
        <Input type="datetime-local" required value={toDateTimeLocalValue(value.endsAt)} onChange={event => {
          const time = Date.parse(event.target.value);
          const iso = Number.isFinite(time) ? new Date(time).toISOString() : "";
          update({ endsAt: toDateTimeLocalValue(iso) === event.target.value ? iso : "" });
        }} />
      </label>
    </div>
    <p className="text-xs text-muted-foreground">
      开批后最多跟进 366 天，至少覆盖一次截止。夏令时跳时顺延，重复时刻按第一次计。
      未交或退回由跟单人补充，已交只待主管核验。升级仅作内部提示。
    </p>
    {ready && <ReportScheduleSummary schedule={value} />}
  </fieldset>;
}
