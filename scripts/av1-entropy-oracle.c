/* Dev-time independent oracle for tests/unit/av1-entropy.spec.ts.
 *
 * Compile against the pinned libaom v3.15.3 source and a generated
 * config/aom_config.h, for example:
 *
 *   cc -I<aom-build-config> -I<aom-src> \
 *      scripts/av1-entropy-oracle.c \
 *      <aom-src>/aom_dsp/entdec.c <aom-src>/aom_dsp/entcode.c \
 *      -o /tmp/av1-entropy-oracle
 *
 * It decodes a deterministic byte file with libaom's own range decoder
 * and prints the symbol/range/tell traces used to pin the TypeScript
 * implementation. The app never links to this file.
 */
#include <stdio.h>
#include <stdlib.h>
#include "aom_dsp/entdec.h"
#include "aom_dsp/prob.h"

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  FILE *f = fopen(argv[1], "rb");
  if (!f) return 2;
  unsigned char buf[4096];
  size_t n = fread(buf, 1, sizeof(buf), f);
  fclose(f);
  od_ec_dec dec;
  od_ec_dec_init(&dec, buf, (uint32_t)n);
  aom_cdf_prob cdf4[5] = { 24576, 16384, 8192, 0, 0 };
  aom_cdf_prob cdf2[3] = { 16384, 0, 0 };
  for (int i = 0; i < 40; i++) {
    int s = od_ec_decode_cdf_q15(&dec, cdf4, 4);
    update_cdf(cdf4, s, 4);
    printf("CDF4 %d %d %u %d\n", i, s, dec.rng, od_ec_dec_tell(&dec));
  }
  for (int i = 0; i < 20; i++) {
    int s = od_ec_decode_cdf_q15(&dec, cdf2, 2);
    update_cdf(cdf2, s, 2);
    printf("CDF2 %d %d %u %d\n", i, s, dec.rng, od_ec_dec_tell(&dec));
  }
  for (int i = 0; i < 1000; i++) {
    int bit = od_ec_decode_bool_q15(&dec, 16384);
    printf("BOOL %d %d %u %d\n", i, bit, dec.rng, od_ec_dec_tell(&dec));
  }
  return 0;
}
