import { createMcpHandler, hostHeaderValidationResponse, localhostAllowedHostnames, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { CostumeItem, PortraitItem, PoseItem } from './src/types/gallery'

type Assets = { fetch(request: Request): Promise<Response> }

const category = z.enum(['portrait', 'costume', 'pose'])
type Category = z.infer<typeof category>

type CatalogItem = {
  id: string
  title: string
  description: string
  search: string
  thumbnail: string
  image: string
  sourceName?: string
  sourceUrl?: string
  views?: CostumeItem['views']
}

async function readCatalog<T>(assets: Assets, origin: string, file: string): Promise<T[]> {
  const response = await assets.fetch(new Request(new URL(`/data/${file}.json`, origin)))
  if (!response.ok || !response.headers.get('Content-Type')?.includes('application/json')) {
    throw new Error(`无法读取图库目录 ${file}`)
  }
  return (await response.json()) as T[]
}

async function loadCatalog(assets: Assets, origin: string, type: Category): Promise<CatalogItem[]> {
  if (type === 'portrait') {
    const items = await readCatalog<PortraitItem>(assets, origin, 'portrait-zh')
    return items.map((item) => ({
      id: item.id,
      title: item.标题,
      description: [item.分区, item.发长, item.发型名称].filter(Boolean).join(' · '),
      search: item.检索,
      thumbnail: item.缩略图,
      image: item.原图,
    }))
  }

  if (type === 'pose') {
    const items = await readCatalog<PoseItem>(assets, origin, 'pose-zh')
    return items.map((item) => ({
      id: item.id,
      title: item.姿势名称,
      description: [item.体系, item.分类, item.角度, item.姿势编号].filter(Boolean).join(' · '),
      search: item.检索,
      thumbnail: item.缩略图,
      image: item.原图,
    }))
  }

  const catalogs = await Promise.all(
    ['costume-zh', 'costume-anime-zh', 'costume-gia-anime-zh', 'costume-shisei-zh']
      .map((file) => readCatalog<CostumeItem>(assets, origin, file)),
  )
  return catalogs.flat().map((item) => ({
    id: item.id,
    title: item.服装名称,
    description: [item.一级分类 ?? '现实', item.分类, item.标签.join('、'), item.关键词].filter(Boolean).join(' · '),
    search: item.检索,
    thumbnail: item.缩略图,
    image: item.原图,
    sourceName: item.来源 ?? 'ギア · 写实服装',
    sourceUrl: item.来源地址 ?? 'https://ai-costume-gallery.pages.dev/',
    views: item.views,
  }))
}

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
}

async function imageContent(assets: Assets, origin: string, match: { id: string; title: string; thumbnailUrl: string }) {
  const url = new URL(match.thumbnailUrl)
  if (url.origin === origin && url.pathname.startsWith('/thumbs/')) {
    const response = await assets.fetch(new Request(url)).catch(() => undefined)
    const mimeType = response?.headers.get('Content-Type')?.split(';')[0]
    if (response?.ok && mimeType?.startsWith('image/')) {
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.length > 0 && bytes.length <= 128 * 1024) {
        return { type: 'image' as const, mimeType, data: bytes.toBase64() }
      }
    }
  }
  return { type: 'resource_link' as const, uri: url.href, name: match.id, title: match.title }
}

export async function handleMcp(request: Request, assets: Assets): Promise<Response> {
  const { origin, protocol } = new URL(request.url)
  const browserOrigin = request.headers.get('Origin')
  if (browserOrigin !== null && browserOrigin !== origin) {
    return new Response('Forbidden Origin', { status: 403 })
  }
  if (protocol === 'http:') {
    const rejected = hostHeaderValidationResponse(request, localhostAllowedHostnames())
    if (rejected) return rejected
  }

  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'ai-pose-gallery-zh', version: '1.0.0' })
    server.registerTool('search_gallery', {
      title: '查询头像、服饰和姿势参考图',
      description: '按名称、关键词或编号查询指定类别，返回图片和图库描述。多个关键词用空格分隔。',
      inputSchema: z.object({
        category: category.describe('portrait 头像、costume 服饰、pose 姿势'),
        query: z.string().trim().min(1).max(120).describe('名称、标签、分类、角度或编号'),
        limit: z.number().int().min(1).max(8).default(3).describe('最多返回几条结果'),
      }),
      annotations: { readOnlyHint: true },
    }, async ({ category, query, limit }) => {
      const keyword = normalize(query)
      const terms = keyword.split(' ')
      const catalog = await loadCatalog(assets, origin, category)
      const matches = catalog.flatMap((item) => {
        const id = normalize(item.id)
        const title = normalize(item.title)
        const description = normalize(`${item.description} ${item.search}`)
        if (!terms.every((term) => id.includes(term) || title.includes(term) || description.includes(term))) return []
        const score = id === keyword ? 3 : title === keyword ? 2 : title.includes(keyword) ? 1 : 0
        return [{ item, score }]
      })
      matches.sort((a, b) => b.score - a.score)

      const results = matches.slice(0, limit).map(({ item }) => ({
        id: item.id,
        title: item.title,
        description: item.description,
        imageUrl: new URL(item.image, origin).href,
        thumbnailUrl: new URL(item.thumbnail, origin).href,
        sourceName: item.sourceName,
        sourceUrl: item.sourceUrl,
        views: item.views?.map((view) => ({ label: view.label, imageUrl: new URL(view.原图, origin).href })),
      }))
      const output = { category, total: matches.length, results }
      const images = await Promise.all(results.map((match) => imageContent(assets, origin, match)))
      return { structuredContent: output, content: [{ type: 'text', text: JSON.stringify(output) }, ...images] }
    })
    return server
  }, { maxRequestBodySize: 32 * 1024 })
  return handler.fetch(request)
}
