import type { Turn } from "@hobo/ai/model-route";
import { bundledModel } from "./bundled-model.js";
import type { ModelReply, ModelRequest } from "./messages.js";

declare const self: DedicatedWorkerGlobalScope & {
	navigator: { deviceMemory?: number };
};

const source =
	"https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js";
const { model, revision } = bundledModel(self.navigator.deviceMemory);

declare const tokenizerBrand: unique symbol;
declare const streamerBrand: unique symbol;
type Tokenizer = { readonly [tokenizerBrand]: true };
type Streamer = { readonly [streamerBrand]: true };
type Stop = { interrupt(): void; reset(): void };
type Progress = { file?: string; progress?: number };
type PipelineOptions = {
	revision: string;
	device: "wasm";
	dtype: "int8";
	progress_callback: (event: Progress) => void;
};
type Generated = { generated_text: Turn[] }[];
type Library = {
	pipeline(
		task: "text-generation",
		model: string,
		options: PipelineOptions,
	): Promise<Predictor>;
	env: {
		allowLocalModels: boolean;
		backends: { onnx: { wasm: { numThreads: number } } };
	};
	TextStreamer: new (
		tokenizer: Tokenizer,
		options: {
			skip_prompt: true;
			skip_special_tokens: true;
			callback_function: (text: string) => void;
		},
	) => Streamer;
	InterruptableStoppingCriteria: new () => Stop;
};
type Predictor = ((
	turns: Turn[],
	options: {
		max_new_tokens: number;
		do_sample: false;
		streamer: Streamer;
		stopping_criteria: Stop;
	},
) => Promise<Generated>) & { tokenizer: Tokenizer };

const post = (message: ModelReply) => self.postMessage(message);
let loading: Promise<{ library: Library; predict: Predictor }> | undefined;
let queue = Promise.resolve();
const stops = new Map<string, Stop>();

function load() {
	loading ??= (async () => {
		const library: Library = await import(/* @vite-ignore */ source);
		library.env.allowLocalModels = false;
		library.env.backends.onnx.wasm.numThreads = 1;
		const predict = await library.pipeline("text-generation", model, {
			revision,
			device: "wasm",
			dtype: "int8",
			progress_callback: (event) => {
				if (event.file?.endsWith(".onnx") && event.progress)
					post({ progress: Math.floor(event.progress) });
			},
		});
		post({ progress: 100 });
		return { library, predict };
	})();
	loading.catch(() => {
		loading = undefined;
	});
	return loading;
}

async function run({ id, turns, maxTokens }: ModelRequest) {
	try {
		const { library, predict } = await load();
		const stop = new library.InterruptableStoppingCriteria();
		stops.set(id, stop);
		const streamer = new library.TextStreamer(predict.tokenizer, {
			skip_prompt: true,
			skip_special_tokens: true,
			callback_function: (text) => {
				if (text) post({ id, text });
			},
		});
		await predict(turns, {
			max_new_tokens: maxTokens,
			do_sample: false,
			streamer,
			stopping_criteria: stop,
		});
		post({ id, done: true });
	} catch (error) {
		post({
			id,
			done: true,
			error: error instanceof Error ? error.message : "The model failed.",
		});
	} finally {
		stops.delete(id);
	}
}

self.onmessage = ({
	data,
}: MessageEvent<ModelRequest | { cancel: string }>) => {
	if ("cancel" in data) return stops.get(data.cancel)?.interrupt();
	queue = queue.then(() => run(data));
};
