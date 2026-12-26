/** Docs drift guard: local Markdown links must resolve, and the format
 *  matrix must cover every registered format and supported media codec. */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { MEDIA_CODECS } from '@/formats/media-codecs'
import { registry } from '@/formats/registry'

const root = process.cwd()

function read(path: string): string {
  return readFileSync(join(root, path), 'utf8')
}

const markdownFiles = [
  'README.md',
  'CONTRIBUTING.md',
  ...readdirSync(join(root, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/${name}`),
]

/** Local link targets in a Markdown file (images included). */
function localLinks(path: string): string[] {
  // HTML comments are where optional/not-yet-added snippets live; they
  // are not rendered links.
  const text = read(path).replace(/<!--[\s\S]*?-->/g, '')
  const targets: string[] = []
  const add = (raw: string) => {
    if (!raw || raw.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return
    const target = raw.split('#')[0]!
    if (target) targets.push(target)
  }
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    add(match[1]!.trim().split(/\s+/)[0]!)
  }
  for (const match of text.matchAll(/<img\b[^>]*?\bsrc=["']([^"']+)["']/g)) {
    add(match[1]!)
  }
  return targets
}

describe('documentation', () => {
  it('has no broken local Markdown links', () => {
    const broken: string[] = []
    for (const file of markdownFiles) {
      for (const target of localLinks(file)) {
        const resolved = resolve(root, dirname(file), target)
        if (!existsSync(resolved)) broken.push(`${file} -> ${target}`)
      }
    }
    expect(broken).toEqual([])
  })

  it('documents every registered format exactly once', () => {
    const doc = read('docs/formats.md')
    const markers = [...doc.matchAll(/<!--\s*registry:\s*([a-z0-9]+)\s*-->/g)].map((m) => m[1]!)
    expect(markers.length).toBe(new Set(markers).size)
    expect([...markers].sort()).toEqual(registry.map((plugin) => plugin.id).sort())
  })

  it('documents every supported container codec', () => {
    const doc = read('docs/formats.md')
    const marker = /<!--\s*supported-media:\s*([a-z0-9,]+)\s*-->/.exec(doc)
    expect(marker, 'supported-media marker').not.toBeNull()
    const documented = marker![1]!.split(',').filter(Boolean).sort()
    const supported = MEDIA_CODECS.filter((codec) => codec.supported)
      .map((codec) => codec.family)
      .sort()
    expect(documented).toEqual(supported)
  })
})