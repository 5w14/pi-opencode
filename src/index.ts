/**
 * OpenCode Zen/Go Provider Extension
 *
 * Model lists are fetched from https://models.dev/api.json at extension startup.
 * Zen models come from the `opencode` provider entry; Go models come from `opencode-go`.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@mariozechner/pi-ai";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

type Modality = "text" | "image";
type OpenCodeProvider = "opencode" | "opencode-go";

interface ModelsDevModel {
	id: string;
	name?: string;
	reasoning?: boolean;
	modalities?: { input?: string[] };
	cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
	limit?: { context?: number; output?: number };
	provider?: { npm?: string };
}

interface ModelsDevProvider {
	models?: Record<string, ModelsDevModel>;
}

type ModelsDevResponse = Partial<Record<OpenCodeProvider, ModelsDevProvider>>;

const MODELS_DEV_API = "https://models.dev/api.json";
const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 16384;

const OAI_COMPAT = {
	supportsDeveloperRole: false,
	supportsReasoningEffort: false,
	maxTokensField: "max_tokens" as const,
};

const OPENCODE_PROVIDERS = ["opencode-zen", "opencode-zen-anthropic", "opencode-go", "opencode-go-anthropic"] as const;

function getAgentDir() {
	return process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function getAuthPath() {
	return join(getAgentDir(), "auth.json");
}

function getModelsCachePath() {
	return join(getAgentDir(), "cache", "pi-opencode", "models.dev.api.json");
}

function saveApiKeyForAllOpenCodeProviders(apiKey: string) {
	const authPath = getAuthPath();
	mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 });

	const data = existsSync(authPath) ? JSON.parse(readFileSync(authPath, "utf-8") || "{}") : {};
	for (const provider of OPENCODE_PROVIDERS) {
		data[provider] = { type: "oauth", access: apiKey, refresh: apiKey, expires: 4102444800000 };
	}

	writeFileSync(authPath, JSON.stringify(data, null, 2), "utf-8");
	try {
		chmodSync(authPath, 0o600);
	} catch {
		// chmod is not always meaningful on Windows.
	}
}

async function loginOpenCodeApiKey(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	callbacks.onAuth({
		url: "https://opencode.ai/auth",
		instructions: "Create or copy your OpenCode API key, then paste it below.",
	});

	const apiKey = (await callbacks.onPrompt({
		message: "Paste your OpenCode API key:",
		placeholder: "opencode API key",
	})).trim();

	if (!apiKey) throw new Error("OpenCode API key cannot be empty");

	saveApiKeyForAllOpenCodeProviders(apiKey);
	return { access: apiKey, refresh: apiKey, expires: 4102444800000 };
}

function opencodeApiKeyLogin(name: string) {
	return {
		name,
		login: loginOpenCodeApiKey,
		refreshToken: async (credentials: OAuthCredentials) => credentials,
		getApiKey: (credentials: OAuthCredentials) => credentials.access,
	};
}

function isAnthropicModel(model: ModelsDevModel) {
	return model.provider?.npm === "@ai-sdk/anthropic";
}

function toPiModel(model: ModelsDevModel, anthropic: boolean) {
	const input = (model.modalities?.input ?? ["text"]).filter((m): m is Modality => m === "text" || m === "image");

	return {
		id: model.id,
		name: model.name ?? model.id,
		reasoning: Boolean(model.reasoning),
		input: input.length ? input : (["text"] as Modality[]),
		cost: {
			input: model.cost?.input ?? 0,
			output: model.cost?.output ?? 0,
			cacheRead: model.cost?.cache_read ?? 0,
			cacheWrite: model.cost?.cache_write ?? 0,
		},
		contextWindow: model.limit?.context ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: model.limit?.output ?? DEFAULT_MAX_TOKENS,
		...(anthropic ? {} : { compat: OAI_COMPAT }),
	};
}

function readCachedModelsDevData() {
	const cachePath = getModelsCachePath();
	if (!existsSync(cachePath)) return undefined;

	try {
		return JSON.parse(readFileSync(cachePath, "utf-8")) as ModelsDevResponse;
	} catch {
		return undefined;
	}
}

function writeCachedModelsDevData(data: ModelsDevResponse) {
	const cachePath = getModelsCachePath();
	mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
	writeFileSync(cachePath, JSON.stringify(data), "utf-8");
}

async function fetchModelsDevData() {
	const response = await fetch(MODELS_DEV_API);
	if (!response.ok) throw new Error(`Failed to fetch ${MODELS_DEV_API}: ${response.status} ${response.statusText}`);
	const data = (await response.json()) as ModelsDevResponse;
	writeCachedModelsDevData(data);
	return data;
}

function getOpenCodeModels(data: ModelsDevResponse, provider: OpenCodeProvider, anthropic: boolean) {
	const models = Object.values(data[provider]?.models ?? {}).filter((model) => isAnthropicModel(model) === anthropic);
	return models.map((model) => toPiModel(model, anthropic));
}

function registerOpenCodeProviders(pi: ExtensionAPI, modelsDevData: ModelsDevResponse) {
	const zenOpenAIModels = getOpenCodeModels(modelsDevData, "opencode", false);
	const zenAnthropicModels = getOpenCodeModels(modelsDevData, "opencode", true);
	const goOpenAIModels = getOpenCodeModels(modelsDevData, "opencode-go", false);
	const goAnthropicModels = getOpenCodeModels(modelsDevData, "opencode-go", true);

	pi.registerProvider("opencode-zen", {
		baseUrl: "https://opencode.ai/zen/v1",
		apiKey: "OPENCODE_API_KEY",
		api: "openai-completions",
		oauth: opencodeApiKeyLogin("OpenCode Zen API Key"),
		models: zenOpenAIModels,
	});

	pi.registerProvider("opencode-zen-anthropic", {
		baseUrl: "https://opencode.ai/zen",
		apiKey: "OPENCODE_API_KEY",
		api: "anthropic-messages",
		oauth: opencodeApiKeyLogin("OpenCode Zen Anthropic API Key"),
		models: zenAnthropicModels,
	});

	pi.registerProvider("opencode-go", {
		baseUrl: "https://opencode.ai/zen/go/v1",
		apiKey: "OPENCODE_API_KEY",
		api: "openai-completions",
		oauth: opencodeApiKeyLogin("OpenCode Go API Key"),
		models: goOpenAIModels,
	});

	pi.registerProvider("opencode-go-anthropic", {
		baseUrl: "https://opencode.ai/zen/go",
		apiKey: "OPENCODE_API_KEY",
		api: "anthropic-messages",
		oauth: opencodeApiKeyLogin("OpenCode Go Anthropic API Key"),
		models: goAnthropicModels,
	});
}

export default function (pi: ExtensionAPI) {
	const cachedModelsDevData = readCachedModelsDevData();
	if (cachedModelsDevData) registerOpenCodeProviders(pi, cachedModelsDevData);

	void fetchModelsDevData()
		.then((freshModelsDevData) => registerOpenCodeProviders(pi, freshModelsDevData))
		.catch((error) => {
			const message = `[pi-opencode] Failed to refresh models.dev cache: ${error instanceof Error ? error.message : String(error)}`;
			if (cachedModelsDevData) console.warn(message);
			else console.error(message);
		});
}
