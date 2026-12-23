import { promptFor, visibleDraft, type DraftInput } from "./puqi-model-prompt";

export type { DraftInput };
export type DraftUpdate = { progress: number } | { text: string } | { done: true } | { error: string };

const assets = "/puqi-model-v1/";
const modelUrl = assets + "Qwen3-0.6B-Q4_K_M.gguf";
const modelSize = 396705472;
const modelHash = "ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a";
const contextSize = 4096;
const maxTokens = 320;
const send = (update: DraftUpdate) => self.postMessage(update);

// Only the subset of the separately deployed @wllama/wllama 4.1.0 ESM API used here.
type WllamaModule = {
  Wllama: new (
    paths: { default: string },
    config: { suppressNativeLog: boolean; logger: Pick<Console, "debug" | "log" | "warn" | "error"> },
  ) => {
    setCompat(value: null): void;
    loadModel(files: Blob[], params: {
      n_threads: number; n_gpu_layers: number; n_ctx: number; n_parallel: number;
      n_batch: number; n_ubatch: number; warmup: boolean; reasoning: boolean;
    }): Promise<void>;
    tokenize(content: string): Promise<number[]>;
    createCompletion(params: {
      prompt: string; stream: true; echo: false; stop: string[]; max_tokens: number;
      temperature: number; top_p: number; top_k: number; presence_penalty: number;
      onData: (chunk: { choices: { text: string }[] }) => void;
    }): Promise<void>;
    exit(): Promise<void>;
  };
};

async function verified(blob: Blob): Promise<boolean> {
  if (blob.size !== modelSize) return false;
  const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("") === modelHash;
}

async function modelFile(): Promise<Blob> {
  let cache: Cache | undefined;
  try {
    cache = await caches.open("puqi-model-v1");
    const cached = await cache.match(modelUrl);
    if (cached) {
      const blob = await cached.blob();
      if (await verified(blob)) return blob;
      await cache.delete(modelUrl);
    }
  } catch {
    // CacheStorage can be unavailable in private browsing.
  }

  const response = await fetch(modelUrl, { mode: "same-origin", redirect: "error", cache: "no-store" });
  if (!response.ok || !response.body) throw new Error();
  let bytes = 0;
  let percent = 0;
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > modelSize) throw new Error();
      const next = Math.floor(90 * bytes / modelSize);
      if (next > percent) send({ progress: next / 100 });
      percent = next;
      controller.enqueue(chunk);
    },
  }));
  const blob = await new Response(stream).blob();
  if (!(await verified(blob))) throw new Error();
  await cache?.put(modelUrl, new Response(blob)).catch(() => undefined);
  return blob;
}

async function generate(input: DraftInput) {
  let failure = "本地模型组件加载失败，请刷新页面后重试。";
  try {
    const moduleUrl = assets + "wllama.js";
    const { Wllama }: WllamaModule = await import(/* @vite-ignore */ moduleUrl);
    const quiet = () => undefined;
    const model = new Wllama({ default: assets + "wllama.wasm" }, {
      suppressNativeLog: true,
      logger: { debug: quiet, log: quiet, warn: quiet, error: quiet },
    });
    model.setCompat(null); // The default compatibility build is hosted on a public CDN.
    try {
      failure = "模型下载或校验失败，请检查连接后重试。";
      const file = await modelFile();
      send({ progress: 0.95 });
      failure = "本地模型加载失败，请关闭其他占用内存的页面或换用新版浏览器重试。";
      await model.loadModel([file], {
        n_threads: 1, n_gpu_layers: 0, n_ctx: contextSize, n_parallel: 1,
        n_batch: 128, n_ubatch: 128, warmup: false, reasoning: false,
      });
      send({ progress: 1 });
      failure = input.mode === "edit" ? "未能生成修改建议，请精简原文或要求后重试。" : "未能生成草稿，请精简任务或职责后重试。";
      const { completion, echoes } = promptFor(input);
      if ((await model.tokenize(completion.prompt)).length + maxTokens > contextSize) throw new Error();
      let raw = "";
      let text = "";
      const publish = (final = false) => {
        const next = visibleDraft(raw, echoes, final);
        if (text !== next) send({ text: next });
        text = next;
      };
      await model.createCompletion({
        ...completion, stream: true, echo: false, max_tokens: maxTokens,
        onData({ choices }) {
          raw += choices[0]?.text ?? "";
          publish();
        },
      });
      publish(true);
      if (!text) throw new Error();
    } finally {
      await model.exit();
    }
    send({ done: true });
  } catch {
    send({ error: failure });
  }
}

self.addEventListener("message", ({ data }: MessageEvent<DraftInput>) => void generate(data), { once: true });
