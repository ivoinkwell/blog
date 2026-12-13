/**
 * Memos API 客户端适配器
 * 直接从 Memos API 获取数据并转换为动态系统格式
 * @author: CuteLeaf <xiaye@msn.com>
 */
import { Marked } from "marked";

interface MemoAttachment {
	name: string;
	filename: string;
	type: string;
	externalLink: string;
}

interface MemoLocation {
	placeholder?: string;
}

interface Memo {
	name: string;
	state: string;
	creator: string;
	createTime: string;
	updateTime: string;
	content: string;
	visibility: string;
	pinned: boolean;
	attachments: MemoAttachment[];
	location?: MemoLocation;
}

interface MemosApiResponse {
	memos: Memo[];
	nextPageToken: string;
}

export interface DynamicImage {
	alt: string;
	src: string;
	title?: string;
}

export interface DynamicEntry {
	id: string;
	published: number;
	html: string;
	images: DynamicImage[];
	searchText: string;
	pinned?: boolean;
	location?: string;
}

/**
 * 专用的 marked 实例，用于把 Memos 的 Markdown 渲染为 HTML
 * 启用 GFM 与单换行转 <br>（贴近 Memos 的社交化渲染效果），
 * 链接默认新标签页打开并防止反向标签页劫持；
 * 图片由 extractImages 单独提取并追加到内容后，故此处直接渲染为空
 */
const memosMarked = new Marked({ gfm: true, breaks: true });
memosMarked.use({
	renderer: {
		link({ href, title, tokens }) {
			const text = this.parser.parseInline(tokens);
			const titleAttr = title ? ` title="${title}"` : "";
			return `<a href="${href}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
		},
		image() {
			return "";
		},
	},
});

/**
 * 将 Memos 的 Markdown 内容转换为 HTML
 * 图片语法由 marked 的 image 渲染器置空，避免重复渲染
 */
function markdownToHtml(markdown: string): string {
	return memosMarked.parse(markdown) as string;
}

/**
 * 从内容中提取纯文本用于搜索
 */
function extractPlainText(content: string): string {
	return content
		.replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/<[^>]+>/g, " ")
		.replace(/[#>*_`~[\]()-]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * 从 Memos 内容中提取图片
 * 使用 marked 的词法分析器定位图片 token，可正确处理含括号的图片地址与可选标题
 */
function extractImages(memo: Memo, memosApiUrl: string): DynamicImage[] {
	const images: DynamicImage[] = [];

	// 从 Markdown 内容中提取图片
	const tokens = memosMarked.lexer(memo.content);
	memosMarked.walkTokens(tokens, (token) => {
		if (token.type !== "image") return;
		let src = token.href;
		// 处理相对路径
		if (!src.startsWith("http") && !src.startsWith("//")) {
			src = `${memosApiUrl}${src.startsWith("/") ? "" : "/"}${src}`;
		}
		images.push({
			alt: token.text || "",
			src,
			title: token.title || undefined,
		});
	});

	// 从 Memos 附件中提取图片
	if (memo.attachments) {
		for (const attachment of memo.attachments) {
			if (attachment.type.startsWith("image/")) {
				// Memos 文件服务路径: /file/attachments/{id}/{filename}
				const attachmentId = attachment.name.split("/").pop() || "";
				const src =
					attachment.externalLink ||
					`${memosApiUrl}/file/attachments/${attachmentId}/${attachment.filename}`;
				images.push({
					alt: attachment.filename,
					src,
					title: attachment.filename,
				});
			}
		}
	}

	return images;
}

// 请求去重缓存，避免同页面多个组件重复请求
const pendingRequests = new Map<string, Promise<DynamicEntry[]>>();

/**
 * 从 Memos API 获取数据并转换为动态格式
 */
export async function fetchMemos(
	memosApiUrl: string,
	options?: {
		pageSize?: number;
		maxPages?: number;
		parent?: string;
		token?: string;
	},
): Promise<DynamicEntry[]> {
	const cacheKey = `${memosApiUrl}:${options?.parent || ""}`;
	const pending = pendingRequests.get(cacheKey);
	if (pending) return pending;

	const promise = fetchMemosInternal(memosApiUrl, options);
	pendingRequests.set(cacheKey, promise);
	promise.finally(() => pendingRequests.delete(cacheKey));
	return promise;
}

/**
 * Memos REST API 基础路径
 * 26.10 起 /api/v1 被移除（返回 410），新路径为 /api/memos；
 * 更老的实例（0.31 及之前）对 /api/memos 返回 404，需要回退到 /api/v1/memos
 */
const MODERN_API_PATH = "/api/memos";
const LEGACY_API_PATH = "/api/v1/memos";
type MemosApiPath = typeof MODERN_API_PATH | typeof LEGACY_API_PATH;
/** 按实例地址缓存端点探测结果，命中一次后直接复用，避免每次请求都探测 */
const resolvedApiPaths = new Map<string, MemosApiPath>();

async function fetchMemosInternal(
	memosApiUrl: string,
	options?: {
		pageSize?: number;
		maxPages?: number;
		parent?: string;
		token?: string;
	},
): Promise<DynamicEntry[]> {
	// 26.x 的 pageSize 上限为 1000，超过会被服务端强制压到 1000
	const pageSize = options?.pageSize || 1000;
	const maxPages = options?.maxPages || 10;
	const parent = options?.parent || "";
	const token = options?.token || "";
	const headers: Record<string, string> = { Accept: "application/json" };
	if (token) {
		headers.Authorization = `Bearer ${token}`;
	}
	const allMemos: Memo[] = [];
	let pageToken = "";

	for (let page = 0; page < maxPages; page++) {
		const buildUrl = (apiPath: MemosApiPath): URL => {
			const url = new URL(`${memosApiUrl}${apiPath}`);
			url.searchParams.set("pageSize", String(pageSize));
			// 26.11.2 起 ListMemos 默认包含评论，需过滤出顶层动态；旧版不带此过滤
			if (apiPath === MODERN_API_PATH) {
				url.searchParams.set("filter", "parent == null");
			}
			if (pageToken) {
				url.searchParams.set("pageToken", pageToken);
			}
			return url;
		};

		const resolved = resolvedApiPaths.get(memosApiUrl) ?? null;
		let apiPath: MemosApiPath = resolved ?? MODERN_API_PATH;
		let response = await fetch(buildUrl(apiPath).toString(), { headers });

		// 旧实例对新路径返回 404；26.10+ 已移除旧路径（410），此处一并作为回退信号
		if (
			(response.status === 410 || response.status === 404) &&
			apiPath === MODERN_API_PATH &&
			!resolved
		) {
			response = await fetch(buildUrl(LEGACY_API_PATH).toString(), { headers });
			if (response.ok) {
				apiPath = LEGACY_API_PATH;
			}
		}
		if (response.ok) {
			resolvedApiPaths.set(memosApiUrl, apiPath);
		}

		if (!response.ok) {
			const errorText = await response.text().catch(() => "");
			console.error(`[Memos API] ${response.status}: ${errorText}`);
			throw new Error(`Memos API error: ${response.status}`);
		}

		const data: MemosApiResponse = await response.json();
		allMemos.push(...(data.memos || []));

		if (!data.nextPageToken) break;
		pageToken = data.nextPageToken;
	}

	// ListMemos 不按 creator 过滤（filter 虽支持 creator 字段，但取值格式在版本间有差异），
	// 因此这里在客户端按 creator 二次过滤，确保只显示指定用户的动态
	const userFilteredMemos = parent
		? allMemos.filter((memo) => memo.creator === parent)
		: allMemos;

	return userFilteredMemos
		.filter((memo) => memo.state === "NORMAL")
		.map((memo) => {
			const id = memo.name.split("/").pop() || "";
			const published = new Date(memo.createTime).getTime();
			const html = markdownToHtml(memo.content);
			const images = extractImages(memo, memosApiUrl);
			const location = memo.location?.placeholder?.trim() || "";
			const searchText = [extractPlainText(memo.content), location]
				.filter(Boolean)
				.join(" ")
				.toLocaleLowerCase();
			const pinned = memo.pinned || false;

			return {
				id,
				published,
				html,
				images,
				searchText,
				pinned,
				location,
			};
		})
		.sort((a, b) => {
			// 置顶优先，然后按发布时间降序
			if (a.pinned && !b.pinned) return -1;
			if (!a.pinned && b.pinned) return 1;
			return b.published - a.published;
		});
}
