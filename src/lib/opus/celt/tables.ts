/**
 * Static CELT tables for the 48 kHz Opus mode (libopus static_modes_float /
 * quant_bands.c / celt.c ports). The single 48 kHz mode serves all four
 * frame sizes: eBands are in 2.5 ms units (LM = 0..3 → 2.5..20 ms).
 */

/** Band edges in bins of the 2.5 ms frame (120 bins): 21 bands. */
export const eband5ms: readonly number[] = [
  /*0  200 400 600 800  1k 1.2 1.4 1.6  2k 2.4 2.8 3.2  4k 4.8 5.6 6.8  8k 9.6 12k 15.6 */
  0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 34, 40, 48, 60, 78, 100,
]

export const NB_EBANDS = eband5ms.length - 1 // 21

/** Mean energy per band, Q4 log2 units (float variant). */
export const eMeans: readonly number[] = [
  6.4375, 6.25, 5.75, 5.3125, 5.0625, 4.8125, 4.5, 4.375, 4.875, 4.6875,
  4.5625, 4.4375, 4.875, 4.625, 4.3125, 4.5, 4.375, 4.625, 4.75, 4.4375,
  3.75, 3.75, 3.75, 3.75, 3.75,
]

/** Time-prediction coefficients per frame size (0.9, 0.8, 0.65, 0.5). */
export const predCoef: readonly number[] = [
  29440 / 32768, 26112 / 32768, 21248 / 32768, 16384 / 32768,
]

/** Frequency-prediction coefficients per frame size. */
export const betaCoef: readonly number[] = [
  30147 / 32768, 22282 / 32768, 12124 / 32768, 6554 / 32768,
]

export const betaIntra = 4915 / 32768

/**
 * Coarse-energy Laplace probability models: one pair per frame size
 * (4), prediction type (inter/intra), and band. The first number of
 * each pair is the probability of 0, the second the decay rate, Q8.
 */
export const eProbModel: readonly (readonly number[])[][] = [
  /*120-sample frames (2.5 ms)*/
  [
    /*Inter*/
    [
      72, 127, 65, 129, 66, 128, 65, 128, 64, 128, 62, 128, 64, 128,
      64, 128, 92, 78, 92, 79, 92, 78, 90, 79, 116, 41, 115, 40,
      114, 40, 132, 26, 132, 26, 145, 17, 161, 12, 176, 10, 177, 11,
    ],
    /*Intra*/
    [
      24, 179, 48, 138, 54, 135, 54, 132, 53, 134, 56, 133, 55, 132,
      55, 132, 61, 114, 70, 96, 74, 88, 75, 88, 87, 74, 89, 66,
      91, 67, 100, 59, 108, 50, 120, 40, 122, 37, 97, 43, 78, 50,
    ],
  ],
  /*240-sample frames (5 ms)*/
  [
    /*Inter*/
    [
      83, 78, 84, 81, 88, 75, 86, 74, 87, 71, 90, 73, 93, 74,
      93, 74, 109, 40, 114, 36, 117, 34, 117, 34, 143, 17, 145, 18,
      146, 19, 162, 12, 165, 10, 178, 7, 189, 6, 190, 8, 177, 9,
    ],
    /*Intra*/
    [
      23, 178, 54, 115, 63, 102, 66, 98, 69, 99, 74, 89, 71, 91,
      73, 91, 78, 89, 86, 80, 92, 66, 93, 64, 102, 59, 103, 60,
      104, 60, 117, 52, 123, 44, 138, 35, 133, 31, 97, 38, 77, 45,
    ],
  ],
  /*480-sample frames (10 ms)*/
  [
    /*Inter*/
    [
      61, 90, 93, 60, 105, 42, 107, 41, 110, 45, 116, 38, 113, 38,
      112, 38, 124, 26, 132, 27, 136, 19, 140, 20, 155, 14, 159, 16,
      158, 18, 170, 13, 177, 10, 187, 8, 192, 6, 175, 9, 159, 10,
    ],
    /*Intra*/
    [
      21, 178, 59, 110, 71, 86, 75, 85, 84, 83, 91, 66, 88, 73,
      87, 72, 92, 75, 98, 72, 105, 58, 107, 54, 115, 52, 114, 55,
      112, 56, 129, 51, 132, 40, 150, 33, 140, 29, 98, 35, 77, 42,
    ],
  ],
  /*960-sample frames (20 ms)*/
  [
    /*Inter*/
    [
      42, 121, 96, 66, 108, 43, 111, 40, 117, 44, 123, 32, 120, 36,
      119, 33, 127, 33, 134, 34, 139, 21, 147, 23, 152, 20, 158, 25,
      154, 26, 166, 21, 173, 16, 184, 13, 184, 10, 150, 13, 139, 15,
    ],
    /*Intra*/
    [
      22, 178, 63, 114, 74, 82, 84, 83, 92, 82, 103, 62, 96, 72,
      96, 67, 101, 73, 107, 72, 113, 55, 118, 52, 125, 52, 118, 52,
      117, 55, 135, 49, 137, 39, 157, 32, 145, 29, 97, 33, 77, 40,
    ],
  ],
]

/** The small-energy fallback icdf (very low budget). */
export const smallEnergyIcdf: readonly number[] = [2, 1, 0]

/** Spectral spreading decision icdf (none/light/normal/aggressive). */
export const spreadIcdf: readonly number[] = [25, 23, 2, 0]

/** Post-filter tap-set icdf. */
export const tapsetIcdf: readonly number[] = [2, 1, 0]

/** Time-frequency resolution changes per frame size and transient. */
export const tfSelectTable: readonly (readonly number[])[] = [
  /*isTransient=0     isTransient=1 */
  [0, -1, 0, -1, 0, -1, 0, -1], // 2.5 ms
  [0, -1, 0, -2, 1, 0, 1, -1], // 5 ms
  [0, -2, 0, -3, 2, 0, 1, -1], // 10 ms
  [0, -2, 0, -3, 3, 0, 1, -1], // 20 ms
]

/** Spreading decision names. */
export const SPREAD_NAMES = ['none', 'light', 'normal', 'aggressive'] as const

/** The allocation trim icdf (0-10, 5 = flat). */
export const trimIcdf: readonly number[] = [126, 124, 119, 109, 87, 41, 19, 9, 4, 2, 0]

/**
 * Bit allocation table in units of 1/32 bit/sample (modes.c
 * band_allocation): 11 vectors × 21 bands.
 */
export const bandAllocation: readonly number[] = [
  /*0  200 400 600 800  1k 1.2 1.4 1.6  2k 2.4 2.8 3.2  4k 4.8 5.6 6.8  8k 9.6 12k 15.6 */
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  90, 80, 75, 69, 63, 56, 49, 40, 34, 29, 20, 18, 10, 0, 0, 0, 0, 0, 0, 0, 0,
  110, 100, 90, 84, 78, 71, 65, 58, 51, 45, 39, 32, 26, 20, 12, 0, 0, 0, 0, 0, 0,
  118, 110, 103, 93, 86, 80, 75, 70, 65, 59, 53, 47, 40, 31, 23, 15, 4, 0, 0, 0, 0,
  126, 119, 112, 104, 95, 89, 83, 78, 72, 66, 60, 54, 47, 39, 32, 25, 17, 12, 1, 0, 0,
  134, 127, 120, 114, 103, 97, 91, 85, 78, 72, 66, 60, 54, 47, 41, 35, 29, 23, 16, 10, 1,
  144, 137, 130, 124, 113, 107, 101, 95, 88, 82, 76, 70, 64, 57, 51, 45, 39, 33, 26, 15, 1,
  152, 145, 138, 132, 123, 117, 111, 105, 98, 92, 86, 80, 74, 67, 61, 55, 49, 43, 36, 20, 1,
  162, 155, 148, 142, 133, 127, 121, 115, 108, 102, 96, 90, 84, 77, 71, 65, 59, 53, 46, 30, 1,
  172, 165, 158, 152, 143, 137, 131, 125, 118, 112, 106, 100, 94, 87, 81, 75, 69, 63, 56, 45, 20,
  200, 200, 200, 200, 200, 200, 200, 200, 198, 193, 188, 183, 178, 173, 168, 163, 158, 153, 148, 129, 104,
]
