/** 工具层共用：坐标 schema、结果包装、错误转中文摘要。 */
import { Type } from "typebox";
import type { AmapHttpApi } from "../amap/http.ts";
import { AmapError, getSharedAmap } from "../amap/http.ts";
import { ToolInputError } from "../errors.ts";

/** 所有工具共用的单点坐标 schema：只允许一个 {lng,lat} 对象。 */
export const CoordSchema = Type.Object(
	{
		lng: Type.Number({ minimum: -180, maximum: 180, description: "经度（GCJ-02，经度在前）" }),
		lat: Type.Number({ minimum: -90, maximum: 90, description: "纬度" }),
	},
	{
		additionalProperties: false,
		description: "单个点坐标 {lng,lat}；禁止数组、字符串或多目标",
	},
);

export interface ToolTextResult {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown>;
	isError?: boolean;
}

export function textResult(text: string, details: Record<string, unknown> = {}): ToolTextResult {
	return { content: [{ type: "text", text }], details };
}

export function errorResult(text: string, details: Record<string, unknown> = {}): ToolTextResult {
	return { content: [{ type: "text", text }], details, isError: true };
}

/** 把内部错误翻译成模型可读的中文摘要，并保留 errorType 便于上层分支。 */
export function errorToResult(err: unknown): ToolTextResult {
	if (err instanceof ToolInputError) {
		return errorResult(
			`参数错误：${err.message}${err.hint ? `\n提示：${err.hint}` : ""}`,
			{ errorType: "invalid_input" },
		);
	}
	if (err instanceof AmapError) {
		return errorResult(`高德接口失败：${err.message}`, {
			errorType: err.code === "NO_KEY" ? "missing_key" : "amap",
			code: err.code,
		});
	}
	const message = err instanceof Error ? err.message : String(err);
	return errorResult(`执行失败：${message}`, { errorType: "unknown" });
}

/** 未注入 client 时使用环境变量 AMAP_KEY 构造的共享 client。 */
export function resolveApi(injected?: AmapHttpApi): AmapHttpApi {
	return injected ?? getSharedAmap();
}

export function formatDistance(meters: number): string {
	if (meters < 1000) return `${Math.round(meters)} 米`;
	return `${(meters / 1000).toFixed(1)} km`;
}

export function formatFare(fareYuan: number | null): string {
	return fareYuan === null ? "未知" : `¥${fareYuan.toFixed(1)}`;
}
