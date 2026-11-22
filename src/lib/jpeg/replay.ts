/**
 * Cursor replay for JPEG: from the step log up to the timeline cursor,
 * compute the per-component decode progress and the CURRENT BLOCK's
 * partial coefficient state — the DCT tab's live pipeline and the
 * Image tab's block overlay both derive from this, so they can never
 * disagree.
 */
import type { DecodeStep } from '../steps'

export interface JpegCurrentBlock {
  componentIndex: number
  block: number
  /** Partial coefficients, natural order (untouched stay 0). */
  coeffs: Int16Array
  /** Whether this block's EOB has been seen at/behind the cursor. */
  eobSeen: boolean
  /** Coefficients written so far (1 + ACs). */
  written: number
}

export interface JpegCursorState {
  /** Blocks decoded (DC step seen) per component index → count. */
  decodedBlocks: Map<number, number>
  /** The block the cursor is inside (or the last one touched). */
  currentBlock: JpegCurrentBlock | null
  /** Quantization values revealed per table (DQT read order count). */
  quantRevealed: Map<number, number>
  /** Huffman symbols revealed per table, keyed "tc/th". */
  huffmanRevealed: Map<string, number>
}

export function replayJpegCursor(steps: DecodeStep[], upto: number): JpegCursorState {
  const decodedBlocks = new Map<number, number>()
  const quantRevealed = new Map<number, number>()
  const huffmanRevealed = new Map<string, number>()
  let currentBlock: JpegCurrentBlock | null = null

  for (let i = 0; i <= upto && i < steps.length; i++) {
    const step = steps[i]!
    switch (step.type) {
      case 'jpeg:quant-value':
        quantRevealed.set(step.tableId, (quantRevealed.get(step.tableId) ?? 0) + 1)
        break
      case 'jpeg:huffman-symbol':
        huffmanRevealed.set(
          `${step.tc}/${step.th}`,
          (huffmanRevealed.get(`${step.tc}/${step.th}`) ?? 0) + 1,
        )
        break
      case 'jpeg:dc': {
        // A block's decode starts with its DC coefficient.
        if (
          !currentBlock ||
          currentBlock.componentIndex !== step.componentIndex ||
          currentBlock.block !== step.block
        ) {
          currentBlock = {
            componentIndex: step.componentIndex,
            block: step.block,
            coeffs: new Int16Array(64),
            eobSeen: false,
            written: 0,
          }
        }
        currentBlock.coeffs[0] = step.value
        currentBlock.written = Math.max(currentBlock.written, 1)
        decodedBlocks.set(
          step.componentIndex,
          Math.max(decodedBlocks.get(step.componentIndex) ?? 0, step.block + 1),
        )
        break
      }
      case 'jpeg:ac':
        if (currentBlock && step.natural >= 0) {
          currentBlock.coeffs[step.natural] = step.value
          currentBlock.written++
        }
        break
      case 'jpeg:eob':
        if (currentBlock) currentBlock.eobSeen = true
        break
    }
  }

  return { decodedBlocks, currentBlock, quantRevealed, huffmanRevealed }
}
