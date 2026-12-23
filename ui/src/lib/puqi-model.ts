import { editRequest, type DraftInput } from "./puqi-model-prompt";
import type { DraftUpdate } from "./puqi-model.worker";

type DraftOptions = DraftInput & {
  signal: AbortSignal;
  onText: (entire: string) => void;
  onProgress: (ratio: number) => void;
};

let active: AbortSignal | undefined;

export async function generateDraft(options: DraftOptions): Promise<string> {
  const { signal, onText, onProgress } = options;
  signal.throwIfAborted();
  let input: DraftInput;
  if (options.mode === "edit") {
    const { command, original } = options;
    if (!command.trim() || !original.trim()) throw new Error("请选择原文并填写修改要求。");
    if (editRequest(options).length > 1000) throw new Error("请将原文和修改要求精简至 1000 字以内。");
    input = { mode: "edit", command, original };
  } else {
    const { position, name, instructions, task } = options;
    if (!task.trim()) throw new Error("请填写任务。");
    if (instructions.length > 1200 || task.length > 1000) {
      throw new Error("请将岗位职责缩短至 1200 字以内，任务缩短至 1000 字以内。");
    }
    input = { position, name, instructions, task };
  }
  if (active && !active.aborted) throw new Error("请先停止正在生成的草稿。");
  if (!globalThis.crypto?.subtle || typeof Worker === "undefined" || typeof WebAssembly === "undefined") {
    throw new Error("此页面无法运行本地模型。请使用新版浏览器，通过安全连接打开 B-Project。");
  }

  // A fresh worker isolates each prompt and lets Stop interrupt hashing, WASM load and inference.
  const worker = new Worker(new URL("./puqi-model.worker.ts", import.meta.url), { type: "module" });
  active = signal;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      worker.onerror = worker.onmessageerror = () => reject(new Error("本地模型未能运行，请刷新页面后重试。"));
      let text = "";
      worker.onmessage = ({ data }: MessageEvent<DraftUpdate>) => {
        if (signal.aborted) return;
        try {
          if ("error" in data) reject(new Error(data.error));
          else if ("progress" in data) onProgress(data.progress);
          else if ("text" in data) {
            text = data.text;
            onText(text);
          } else resolve(text);
        } catch (error) {
          reject(error);
        }
      };
      onProgress(0);
      signal.throwIfAborted();
      worker.postMessage(input);
    });
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
    worker.onmessage = null;
    worker.terminate();
    if (active === signal) active = undefined;
  }
}
