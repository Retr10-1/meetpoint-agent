/**
 * 高德 Web 服务 API 的最小 HTTP 封装。
 *
 * 统一处理：AMAP_KEY 注入、串行限速（默认 350ms 一次）、单次超时、
 * 网络错误/5xx/限流（10004/10021）最多尝试 3 次（按尝试次数递增退避）、
 * status != 1 时抛出带中文提示的 AmapError。
 * 工具层不直接接触 fetch，便于注入 fake 做离线测试。
 */

const BASE_URL = "https://restapi.amap.com";

export const AMAP_KEY_ENV = "AMAP_KEY";

/** 接口抽象：只有 get 一个方法，测试里用 fixture 实现即可。 */
export interface AmapHttpApi {
	get<T>(
		path: string,
		params: Record<string, string | number | undefined>,
		signal?: AbortSignal,
	): Promise<T>;
}

interface AmapEnvelope {
	status?: string;
	info?: string;
	infocode?: string;
}

const ERROR_HINTS: Record<string, string> = {
	"10001": "Key 无效或已过期，请检查环境变量 AMAP_KEY",
	"10003": "该 Key 日访问量已超限",
	"10004": "单位时间访问量超限（QPS），请降低调用频率",
	"10009": "Key 的平台类型不匹配，需要「Web 服务」类型的 Key",
	"10010": "IP 访问超限",
	"10012": "IP 白名单限制",
	"10013": "Key 已被删除",
	"10019": "请求参数非法",
	"10020": "请求参数非法",
	"10021": "并发请求超限（CUQPS），请降低调用频率或减少并发提名城市",
	"10026": "账号配额已用尽",
	"20000": "请求参数错误",
	"20001": "缺少必要参数",
	"20002": "参数超出允许范围",
	"20003": "查询无结果",
	"20800": "跨城公交参数异常：请检查 city1/city2 是否与起终点所在城市一致",
	"20801": "公交路线规划失败：起终点可能过远或缺少公共交通覆盖",
	"20802": "跨城公交规划失败：请确认起点与终点分属 city1/city2",
	"20803": "起点或终点不在城市范围内",
};

/** 单次请求的最大尝试次数（含首次）；限流/网络类错误自动退避重试。 */
const MAX_ATTEMPTS = 3;
/** 重试基础退避时长：第 n 次重试前等待 n×该值（400ms、800ms）。 */
const RETRY_BACKOFF_MS = 400;
/** 可自动重试的错误码：网络故障、5xx、QPS 超限（10004）与并发超限（10021）。 */
const RETRYABLE_CODES = new Set(["NETWORK", "HTTP_5XX", "10004", "10021"]);

export class AmapError extends Error {
	readonly code: string;
	readonly info: string | undefined;

	constructor(message: string, code: string, info?: string) {
		super(message);
		this.name = "AmapError";
		this.code = code;
		this.info = info;
	}
}

export interface AmapHttpOptions {
	key: string;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	minIntervalMs?: number;
}

export class AmapHttp implements AmapHttpApi {
	readonly #key: string;
	readonly #fetchImpl: typeof fetch;
	readonly #timeoutMs: number;
	readonly #minIntervalMs: number;
	#lastStart = 0;

	constructor(options: AmapHttpOptions) {
		this.#key = options.key;
		this.#fetchImpl = options.fetchImpl ?? fetch;
		this.#timeoutMs = options.timeoutMs ?? 10_000;
		this.#minIntervalMs = options.minIntervalMs ?? 350;
	}

	async get<T>(
		path: string,
		params: Record<string, string | number | undefined>,
		signal?: AbortSignal,
	): Promise<T> {
		const url = new URL(`${BASE_URL}${path}`);
		for (const [name, value] of Object.entries(params)) {
			if (value === undefined || value === "") continue;
			url.searchParams.set(name, String(value));
		}
		url.searchParams.set("key", this.#key);
		const href = url.toString();

		let lastError: AmapError | null = null;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			await this.#waitForSlot(signal);
			try {
				return await this.#requestOnce<T>(href, signal);
			} catch (err) {
				if (err instanceof AmapError && !RETRYABLE_CODES.has(err.code)) {
					throw err;
				}
				lastError = err instanceof AmapError ? err : new AmapError(
					`高德接口请求失败: ${err instanceof Error ? err.message : String(err)}`,
					"NETWORK",
				);
				if (signal?.aborted) throw new AmapError("请求已取消", "ABORTED");
				if (attempt < MAX_ATTEMPTS) {
					// 限流/网络类错误按尝试次数递增退避（400ms、800ms）后再试。
					await sleep(RETRY_BACKOFF_MS * attempt, signal);
				}
			}
		}
		throw lastError ?? new AmapError("高德接口请求失败", "NETWORK");
	}

	async #requestOnce<T>(href: string, signal?: AbortSignal): Promise<T> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
		const onAbort = (): void => controller.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const response = await this.#fetchImpl(href, { signal: controller.signal });
			if (response.status >= 500) {
				throw new AmapError(`高德接口 HTTP ${response.status}`, "HTTP_5XX");
			}
			if (!response.ok) {
				throw new AmapError(`高德接口 HTTP ${response.status}`, `HTTP_${response.status}`);
			}
			const json = (await response.json()) as T & AmapEnvelope;
			if (json.status !== "1") {
				const code = json.infocode && json.infocode.length > 0 ? json.infocode : "UNKNOWN";
				const info = json.info && json.info.length > 0 ? json.info : "未知错误";
				const hint = ERROR_HINTS[code];
				throw new AmapError(
					`高德接口错误 ${code}: ${info}${hint ? `（${hint}）` : ""}`,
					code,
					info,
				);
			}
			return json;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	/** 拉开相邻请求的起始时间，避免触发 QPS 限制。 */
	async #waitForSlot(signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) throw new AmapError("请求已取消", "ABORTED");
		const now = Date.now();
		const waitMs = Math.max(0, this.#minIntervalMs - (now - this.#lastStart));
		this.#lastStart = now + waitMs;
		if (waitMs > 0) {
			await sleep(waitMs, signal);
		}
	}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(new AmapError("请求已取消", "ABORTED"));
	return new Promise<void>((resolve, reject) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(new AmapError("请求已取消", "ABORTED"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

let sharedClient: AmapHttp | undefined;

/** 读取 AMAP_KEY 并复用同一个 client；未配置时抛出可读错误而不是返回空结果。 */
export function getSharedAmap(): AmapHttpApi {
	const key = process.env[AMAP_KEY_ENV]?.trim();
	if (!key) {
		throw new AmapError(
			`未设置环境变量 ${AMAP_KEY_ENV}，无法调用高德接口`,
			"NO_KEY",
			"在启动 agent 前设置 AMAP_KEY=<你的 Web 服务 Key>",
		);
	}
	sharedClient ??= new AmapHttp({ key });
	return sharedClient;
}
