/**
 * ec_laplace_decode (libopus laplace.c port) — the coarse-energy value
 * distribution. Generator form: yields one celt:ec step carrying the
 * interval and the decoded delta, returns the value.
 */
import type { EcDecoder } from '../ec'
import type { DecodeStep, EcMeaning, EcMeaningSpec } from '../../steps'

const LAPLACE_MINP = 1
const LAPLACE_NMIN = 16

function laplaceFreq1(fs0: number, decay: number): number {
  const ft = 32768 - LAPLACE_MINP * (2 * LAPLACE_NMIN) - fs0
  return (ft * (16384 - decay)) >> 15
}

/** Decode one Laplace-distributed value: fs = prob(0)<<7, decay Q21-ish. */
export function* ecLaplaceDecode(
  dec: EcDecoder,
  fs: number,
  decay: number,
  context = 'coarse energy delta',
  spec?: EcMeaningSpec,
): Generator<DecodeStep, number> {
  let val = 0
  let fl = 0
  // fm = ec_decode_bin(dec, 15) — the slot value in [0, 32768).
  let fm: number
  {
    // Inline of ec_decode_bin + search: compute the slot without an
    // intermediate symbol; the update below is the matching ec_dec_update.
    // ec_decode_bin(dec, 15): fs_slot = 32768 - min(val/(rng>>15)+1, 32768)
    // We must NOT consume the EC here — the update happens at the end
    // with the final (fl, fs). Read the slot:
    fm = dec.decodeBin15()
  }
  if (fm >= fs) {
    val++
    fl = fs
    fs = laplaceFreq1(fs, decay) + LAPLACE_MINP
    // Search the decaying part of the PDF.
    while (fs > LAPLACE_MINP && fm >= fl + 2 * fs) {
      fs *= 2
      fl += fs
      fs = (((fs - 2 * LAPLACE_MINP) * decay) >> 15) + LAPLACE_MINP
      val++
    }
    // Everything beyond that has probability LAPLACE_MINP.
    if (fs <= LAPLACE_MINP) {
      const di = (fm - fl) >> 1
      val += di
      fl += 2 * di * LAPLACE_MINP
    }
    if (fm < fl + fs) {
      val = -val
    } else {
      fl += fs
    }
  }
  const fh = Math.min(fl + fs, 32768)
  dec.updateBin15(fl, fh)
  const anchor = dec.anchorForStep()
  const meaning: EcMeaning | undefined = spec
    ? { label: spec.valueLabel ?? String(val), destination: spec.destination }
    : undefined
  yield {
    type: 'celt:ec',
    category: 'celt',
    ...anchor,
    packetIndex: dec.packetIndex,
    method: 'laplace',
    value: val,
    context,
    rng: dec.rng,
    fl,
    fh,
    ft: 32768,
    slot: fm,
    meaning,
    description: `${context}: ${val >= 0 ? '+' : ''}${val} (6 dB steps, Laplace-distributed)${meaning ? ` — ${meaning.label}` : ''} — the window landed in [${fl}, ${fh}) of 32768`,
  }
  return val
}
