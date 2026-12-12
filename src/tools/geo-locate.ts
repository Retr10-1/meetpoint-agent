/** geo_locate：地址/地名 → 坐标 + 城市/区县，是会合规划链路的第一个工具。 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AmapHttpApi } from "../amap/http.ts";
import { geocodeAddress } from "../amap/geo.ts";
import { assertCity, assertTextLength, formatLngLat } from "../amap/validate.ts";
import { errorResult, errorToResult, resolveApi, textResult } from "./common.ts";

const geoParams = Type.Object(
	{
		address: Type.String({
			minLength: 2,
			maxLength: 120,
			description: "结构化地址或地名，例如「杭州市西湖区文三路 138 号」或「上海虹桥火车站」",
		}),
		city: Type.Optional(
			Type.String({
				description: "限定城市：城市中文 / 中文全拼 / citycode / 6 位 adcode（如「杭州市」/「hangzhou」/「0571」/「330100」）",
			}),
		),
	},
	{ additionalProperties: false },
);

export function createGeoLocateTool(api?: AmapHttpApi): ToolDefinition<typeof geoParams> {
	return {
		name: "geo_locate",
		label: "Geo Locate",
		description:
			"把地址或地名解析为高德坐标 {lng,lat}、城市名与 citycode。后续工具的城市参数（transit_leg 的 city1/city2）必须取自这里的 citycode。",
		promptSnippet: "geo_locate: 地址 → {lng,lat} + 城市名 + citycode（会合规划第一步）",
		promptGuidelines: [
			"坐标必须来自 geo_locate 或 meeting_candidates 的返回值，不要凭记忆填写经纬度",
			"v5 公交只认 citycode（如北京 010、杭州 0571），务必把这里的 citycode 记下来，作为 transit_leg 的 origin_citycode / destination_citycode",
		],
		parameters: geoParams,
		execute: async (_toolCallId, params, signal) => {
			try {
				const address = assertTextLength(params.address, "address", 2, 120);
				const city = params.city === undefined ? undefined : assertCity(params.city, "city");
				const hits = await geocodeAddress(resolveApi(api), address, city, signal);
				if (hits.length === 0) {
					return errorResult(`未解析到「${address}」的坐标，请补全省市区或换用更具体的地名。`, {
						address,
						city: city ?? null,
						hits: [],
					});
				}
				const top = hits.slice(0, 3);
				const lines = top.map((hit, index) => {
					const area = [hit.province, hit.city, hit.district]
						.filter((part) => part.length > 0)
						.join(" / ");
					return [
						`${index + 1}. ${hit.formattedAddress || address}`,
						`城市：${hit.city || "未知"}`,
						`citycode：${hit.citycode || "未知（该结果不能直接用于 v5 公交）"}`,
						`区县：${hit.district || "未知"}`,
						`匹配级别：${hit.level || "未知"}`,
						`坐标：${formatLngLat(hit.location)}`,
						area ? `行政：${area}` : "",
					]
						.filter((part) => part.length > 0)
						.join(" | ");
				});
				const text = [
					`地址解析：${address}（命中 ${hits.length} 条，展示前 ${top.length} 条）`,
					...lines,
					"下一步：把坐标传给 meeting_candidates；citycode 将作为 transit_leg 的 origin_citycode / destination_citycode。",
				].join("\n");
				return textResult(text, {
					address,
					city: city ?? null,
					hits: top.map((hit) => ({
						formattedAddress: hit.formattedAddress,
						city: hit.city,
						citycode: hit.citycode,
						district: hit.district,
						adcode: hit.adcode,
						level: hit.level,
						location: hit.location,
					})),
				});
			} catch (err) {
				return errorToResult(err);
			}
		},
	};
}
