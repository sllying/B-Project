import { z } from "zod";
import { looksLikeCredentialToken } from "./secret.js";

export const ASSISTANT_ARTIFACT_MAX_BYTES = 32 * 1024;
const limits = { content: 16384, diff: 8192, toolName: 64, toolVersion: 32, evidence: 512, items: 8 } as const;
const encoder = new TextEncoder();
const fits = (value: string, limit: number) => value.length <= limit && encoder.encode(value).length <= limit;

// Only the public vocabulary below can cross the manual handoff boundary.
// Keep version 1 immutable so a receipt can reconstruct exactly the same package.
export const ASSISTANT_TEMPLATES = {
  csv_import: {
    title: "CSV 导入检查与改进建议",
    task: "为 CSV 导入设计预检方案。逐项写出异常如何识别、如何提示和如何修正，不处理真实表格。",
    checks: {
      headers: "检查表头缺失、重名和列映射歧义，说明何时需人工确认。",
      rows: "检查空行、重复行、列数不齐及引号内的逗号，说明如何定位原行。",
      formulas: "识别可能被表格软件当作公式的单元格，给出保留原值和安全展示建议。",
    },
    acceptance: "每项应有检查步骤、预期现象和改进建议。区分阻止导入与可人工复核的情况。",
  },
  purchase_arrival: {
    title: "采购到料核对清单",
    task: "拟一份采购单、到货和检验记录的通用人工核对清单。逐项写出所需依据和异常处理方式。",
    checks: {
      batches: "按采购行、物料规格与批次对应到货记录，列明错批、缺项时的补证步骤。",
      quantities: "核对单位、分批实收与待收数量，列明短收、超收和重复收货的处理步骤。",
      inspection: "核对检验记录与实收批次，分开列出待检、不合格和需复查的情形。",
    },
    acceptance: "每项应有核对依据、判断条件和待办。缺证或部分到货要保留未决项，不代替签收。",
  },
} as const;
for (const template of Object.values(ASSISTANT_TEMPLATES)) {
  Object.freeze(template.checks);
  Object.freeze(template);
}
Object.freeze(ASSISTANT_TEMPLATES);

export const ASSISTANT_PROHIBITED = Object.freeze([
  "仅限本次一跳，不得转委派、联网、登录、调用接口或使用平台模型与积分。",
  "只按本包列出的检查项处理，不读取其他文件、私聊、附件或业务数据，不索取身份信息、口令或令牌。",
  "仅拟定指定相对目录内的一个文本候选，不运行命令或脚本，不修改原件，不发布、不下单、不代签收。",
  "到期或收到撤回通知后停止处理。下载副本无法远程收回，请自行删除。",
]);

export const ASSISTANT_DIRECTORY = "output";
export const ASSISTANT_FILE_NAME = "candidate.txt";
export const ASSISTANT_RETURN_FORMAT = [
  `只返回一个 UTF-8 JSON 对象，最多 ${ASSISTANT_ARTIFACT_MAX_BYTES} 字节，无 BOM、重复键、额外字段或代码围栏。按下列结构替换各值。`,
  JSON.stringify({
    version: 1, delegationId: "照抄本包的 delegationId", packageDigest: "照抄本包的 packageDigest",
    fileName: ASSISTANT_FILE_NAME, content: "候选文件全文", diff: "可选的差异说明，无差异时删掉此字段",
    toolName: "工具名", toolVersion: "工具版本", evidence: ["声明检查方法、观察结果和未验证项，未测试请明确写未测试"],
  }),
  `按 UTF-8 字节计，正文最多 ${limits.content}，差异最多 ${limits.diff}。仅这两项可用转义的换行符。`,
  `工具名最多 ${limits.toolName}，版本最多 ${limits.toolVersion}。只用中英文、数字、空格、点、下划线和加减号，以文字或数字开头。`,
  `证据为 1 至 ${limits.items} 条不同的单行文字，每条最多 ${limits.evidence} 字节。`,
  "只写中英文、数字和常用标点。不得含链接、路径、标记、脚本、凭据、联系方式或私密资料。工具与证据仅为声明，候选须经本人核实并另行交付签收。",
  "每包只能回传一次，请本人在有效期内从原工作台手动导入。",
].join("\n");

const selection = {
  template: z.enum(["csv_import", "purchase_arrival"]),
  checks: z.array(z.string().min(1).max(16)).min(1).max(3),
};

function selectedChecks({ template, checks }: AssistantSelection) {
  const options: Readonly<Record<string, string>> = ASSISTANT_TEMPLATES[template].checks;
  return checks.length <= 3 && new Set(checks).size === checks.length &&
    checks.every((key) => Object.hasOwn(options, key));
}

const selectionObject = z.strictObject(selection);
export type AssistantSelection = z.infer<typeof selectionObject>;
export const assistantSelectionSchema = selectionObject.refine(selectedChecks);

const delegationId = z.uuidv4().lowercase();
const expiresAt = z.iso.datetime({ precision: 3 });
const packageInput = z.strictObject({ ...selection, delegationId, expiresAt }).refine(selectedChecks);
const binding = {
  version: z.literal(1), delegationId, packageDigest: z.string().regex(/^[0-9a-f]{64}$/),
  fileName: z.literal(ASSISTANT_FILE_NAME),
};

function instructions({ template, checks }: AssistantSelection) {
  const { task, acceptance, checks: options } = ASSISTANT_TEMPLATES[template];
  const requirements = checks.map((key) => (options as Readonly<Record<string, string>>)[key]);
  return { task, requirements, acceptance };
}

export function assistantPackageContents(input: z.infer<typeof packageInput>): Omit<AssistantPackage, "packageDigest"> {
  const { delegationId, template, checks, expiresAt } = input;
  const parsed = packageInput.safeParse({ delegationId, template, checks, expiresAt });
  if (!parsed.success) throw new Error("任务包参数无效");
  return {
    version: 1, ...parsed.data, ...instructions(parsed.data),
    directory: ASSISTANT_DIRECTORY, fileName: ASSISTANT_FILE_NAME,
    prohibited: [...ASSISTANT_PROHIBITED], returnFormat: ASSISTANT_RETURN_FORMAT,
  };
}

// A structurally valid but edited instruction must not become a download.
export const assistantPackageSchema = z.strictObject({
  ...binding, ...selection, expiresAt, directory: z.literal(ASSISTANT_DIRECTORY),
  task: z.string(), requirements: z.array(z.string()).min(1).max(3), acceptance: z.string(),
  prohibited: z.array(z.string()).length(ASSISTANT_PROHIBITED.length), returnFormat: z.literal(ASSISTANT_RETURN_FORMAT),
}).refine((pack) => {
  if (!selectedChecks(pack)) return false;
  const expected = instructions(pack);
  return pack.task === expected.task && pack.acceptance === expected.acceptance &&
    pack.requirements.length === expected.requirements.length &&
    pack.requirements.every((line, i) => line === expected.requirements[i]) &&
    pack.prohibited.every((line, i) => line === ASSISTANT_PROHIBITED[i]);
});
export type AssistantPackage = z.infer<typeof assistantPackageSchema>;

// The command wrapper and the original embedded file use the same decoder.
// As in cap/1, compare before schema projection. Re-encode string tokens so
// formatting and Unicode escapes are legal, but duplicate keys (including
// escaped aliases), rounded numbers and noncanonical numeric spellings fail.
// Both protocols have no numeric object keys, shallow nesting, and under 20
// members. Cap fan-out before Zod can build an issue for every invalid item.
export function parseAssistantJson(raw: string): unknown {
  if (typeof raw !== "string" || !fits(raw, 72 * 1024)) return null;
  try {
    const value: unknown = JSON.parse(raw);
    let depth = 0;
    let separators = 0;
    const compact = raw.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+|[{},[\]]/g, (token) => {
      if (token[0] === '"') {
        const decoded: string = JSON.parse(token);
        if (/[\p{Cs}\uFFFD]/u.test(decoded)) throw new Error();
        return JSON.stringify(decoded);
      }
      if (token === ",") {
        if (++separators > 32) throw new Error();
      } else if (token === "{" || token === "[") {
        if (++depth > 8) throw new Error();
      } else if (token === "}" || token === "]") {
        depth--;
      } else return "";
      return token;
    });
    return compact === JSON.stringify(value) ? value : null;
  } catch {
    return null;
  }
}

// Screen common disclosures in all fields. These checks do not certify a
// candidate as safe to share. Text must remain private and inert after review.
const credentialLabel = /password|passphrase|passwd|pwd|secret|token|bearer|cookie|authorization|credential|(?:api|private|access)[-_]?key/i;
const privateLabel = /口令|密码|密钥|私钥|令牌|验证码|身份证|手机号|微信号|(?:客户|姓名|联系人|电话|邮箱|地址|单价|底价|账号|账户|用户名):/;
const tokenPrefix = /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|glpat-|xox[baprs]-|github_pat_|AKIA|AIza)[a-z0-9_-]{4,}/i;
const scheme = /(?:https?|ftps?|file|mailto|data|javascript|vbscript|tel|sms|blob|shell|about):|%[\da-f]{2}/i;
const address = /www\.|[\p{Script=Han}a-z0-9-]\.[a-z]{2,}|[\p{Script=Han}a-z-]\.[\p{Script=Han}]{2,}|(?:\d+\.){3}\d+/iu;

// Preserve the exact submitted text for the digest. Fold only for screening.
// Exclude markup delimiters, paths, email markers, escapes and controls.
function safeText(value: string) {
  if (!/[\p{Script=Han}a-z0-9]/iu.test(value) ||
      /[^\p{Script=Han}a-zA-Z0-9 \n.,:;!?'"()_+%#*，。；：！？、‘’“”（）【】《》…—％＋－-]/u.test(value) ||
      /\p{Default_Ignorable_Code_Point}/u.test(value)) return false;
  const folded = value.normalize("NFKC");
  const compact = folded.replace(/\s+/g, "");
  if (address.test(folded) || scheme.test(compact)) return false;
  if (credentialLabel.test(compact) || privateLabel.test(compact) || tokenPrefix.test(folded)) return false;
  if (/\d(?:[-().+]*\d){6}/.test(compact) || /[a-z0-9_-]{24}/i.test(folded)) return false;
  return !(folded.match(/[A-Za-z0-9._-]+/g) ?? []).some(looksLikeCredentialToken);
}

function textField(maxBytes: number, multiline = false) {
  return z.string().refine((value) =>
    fits(value, maxBytes) && (multiline || !value.includes("\n")) && safeText(value));
}

const toolLabel = (limit: number) => textField(limit).regex(/^[\p{Script=Han}a-zA-Z0-9][\p{Script=Han}a-zA-Z0-9 ._+-]*$/u);
export const assistantArtifactSchema = z.strictObject({
  ...binding, content: textField(limits.content, true), diff: textField(limits.diff, true).optional(),
  toolName: toolLabel(limits.toolName), toolVersion: toolLabel(limits.toolVersion),
  evidence: z.array(textField(limits.evidence)).min(1).max(limits.items)
    .refine((items) => new Set(items.map((s) => s.normalize("NFKC").trim())).size === items.length),
});
export type AssistantArtifact = z.infer<typeof assistantArtifactSchema>;

export function parseAssistantArtifact(raw: string): AssistantArtifact | null {
  if (typeof raw !== "string" || !fits(raw, ASSISTANT_ARTIFACT_MAX_BYTES)) return null;
  return assistantArtifactSchema.safeParse(parseAssistantJson(raw)).data ?? null;
}
