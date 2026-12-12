/** 工具层参数校验错误：message 面向模型，hint 给出可执行的修正建议。 */
export class ToolInputError extends Error {
	readonly hint: string | undefined;

	constructor(message: string, hint?: string) {
		super(message);
		this.name = "ToolInputError";
		this.hint = hint;
	}
}
