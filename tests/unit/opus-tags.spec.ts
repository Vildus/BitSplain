/**
 * OpusTags comments are arbitrary byte strings and real files put
 * multi-megabyte cover art in METADATA_BLOCK_PICTURE. Decoding the tags
 * must not spread the whole comment into String.fromCharCode.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeOpus } from '@/lib/opus/opus-model'

const dir = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))

describe('OpusTags with a large comment', () => {
  it('decodes the comment without hitting the argument limit', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'tags-large-comment.opus')))
    const model = decodeOpus(bytes, 'tags-large-comment.opus')
    expect(model.error).toBeUndefined()
    expect(model.container.comments).toHaveLength(1)
    expect(model.container.comments[0]).toHaveLength(300000)
    expect(model.container.comments[0]!.startsWith('AAAA')).toBe(true)
    // A packet spanning pages is assembled from its payload fragments;
    // the intervening Ogg page headers are not comment bytes.
    expect(model.container.comments[0]).toBe('A'.repeat(300000))
  })
})