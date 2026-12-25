import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'

/** Resolves to `src/web` from both `src/server` (tsx) and `dist/server` (compiled). */
export const WEB_DIR = fileURLToPath(new URL('../../src/web/', import.meta.url))

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}

/** Photos and fonts never change under the same name; code is revalidated so a deploy shows at once. */
const LONG_LIVED = new Set(['.webp', '.woff2'])

/**
 * Serves the plain HTML/CSS/JS interface. Only known file types inside `src/web` can be read, and
 * only from its public folders, so no path can reach source code, `.env` or the database files.
 */
export function createWebRoutes(webDir: string = WEB_DIR) {
  const app = new Hono()

  const serve = async (relativePath: string, ifNoneMatch: string | undefined): Promise<Response | null> => {
    const filePath = normalize(join(webDir, relativePath))
    if (!filePath.startsWith(webDir.endsWith(sep) ? webDir : webDir + sep)) return null
    const contentType = CONTENT_TYPES[extname(filePath)]
    if (!contentType) return null
    const info = await stat(filePath).catch(() => null)
    if (!info?.isFile()) return null
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': LONG_LIVED.has(extname(filePath)) ? 'public, max-age=604800' : 'no-cache',
      ETag: `"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`,
    }
    if (ifNoneMatch === headers.ETag) return new Response(null, { status: 304, headers })
    return new Response(new Uint8Array(await readFile(filePath)), { status: 200, headers })
  }

  app.get('/', async (c) => (await serve('index.html', c.req.header('if-none-match'))) ?? c.notFound())
  app.get('/:folder{styles|js|photos|fonts}/*', async (c) => {
    let path: string
    try {
      path = decodeURIComponent(new URL(c.req.url).pathname).slice(1)
    } catch {
      return c.notFound()
    }
    return (await serve(path, c.req.header('if-none-match'))) ?? c.notFound()
  })
  return app
}
