#!/usr/bin/env node
/**
 * Serves the site for a local look at the Supported models page:
 *
 *   node tools/models-preview.mjs                       the site alone: /catalog/ is missing
 *   node tools/models-preview.mjs --sample ../../consensflow
 *                                                       with unsigned samples made from the app
 *   node tools/models-preview.mjs --catalog some/folder with a folder's stable.json and alpha.json
 *
 * then open http://localhost:4500/models/ (--port N for another). The catalog
 * served at /catalog/ comes from the folder given, never from a copy in the
 * site: nothing here writes a catalog/*.json the app would trust.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeSamples } from './models-sample.mjs'

const SITE = resolve(fileURLToPath(new URL('..', import.meta.url)))
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8',
}

/** Where `path` is served from: /catalog/ from `catalogDir` when one is given, else the site. */
function fileFor(path, catalogDir) {
  const rel = normalize(decodeURIComponent(path)).replace(/^[/\\]+/, '')
  const [root, inside] = catalogDir && rel.startsWith(`catalog${sep}`) ? [catalogDir, rel.slice('catalog/'.length)] : [SITE, rel]
  const file = resolve(root, inside)
  const hidden = inside.split(sep).some((part) => part.startsWith('.'))
  return file.startsWith(root + sep) && !hidden ? file : null
}

/** Starts the preview on `port` (0: any). Resolves to its URL and a way to stop it. */
export function servePreview({ port = 0, catalogDir } = {}) {
  const catalog = catalogDir && resolve(catalogDir)
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost')
    if (pathname === '/models') {
      res.writeHead(301, { location: '/models/' }).end()
      return
    }
    try {
      const file = fileFor(pathname.endsWith('/') ? `${pathname}index.html` : pathname, catalog)
      if (!file || !statSync(file).isFile()) throw new Error('not a file')
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      res.end(readFileSync(file))
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('not found')
    }
  })
  return new Promise((done) => {
    server.listen(port, '127.0.0.1', () => {
      const url = `http://localhost:${server.address().port}`
      done({ url, close: () => new Promise((closed) => { server.close(closed); server.closeAllConnections() }) })
    })
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  let catalogDir = flag('--catalog')
  let temp
  if (flag('--sample')) {
    temp = mkdtempSync(join(tmpdir(), 'models-sample-'))
    catalogDir = writeSamples(resolve(flag('--sample')), temp)
  }
  const { url } = await servePreview({ port: Number(flag('--port') ?? 4500), catalogDir })
  console.log(`${url}/models/  (catalog: ${catalogDir ?? 'none, the site alone'})`)
  const stop = () => { if (temp) rmSync(temp, { recursive: true, force: true }); process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
