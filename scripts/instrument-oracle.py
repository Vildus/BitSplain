#!/usr/bin/env python3
"""
Instrument the libopus oracle clone (default: .corpus/opus-src) with the
SILK/hybrid dumps the corpus + tests verify against (all under
SILK_DBG / SYN_DBG / LOOKAHEAD_DBG env vars), and add the
'restricted-hybrid' application (mode-forced hybrid encoding — the
corpus needs guaranteed hybrid packets, which neither ffmpeg nor the
stock applications provide).

Idempotent: safe to run repeatedly. Rebuild afterwards with:
    cmake --build build -j24
"""

import os
import sys

SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), '..', '.corpus', 'opus-src')


def patch(path, old, new, label):
    full = os.path.join(SRC, path)
    src = open(full).read()
    if new in src:
        print(f'  {label}: already applied')
        return
    if old not in src:
        sys.exit(f'{label}: anchor not found in {path}')
    src = src.replace(old, new, 1)
    open(full, 'w').write(src)
    print(f'  {label}: patched')


def ensure_include(path, anchor, includes, label):
    """Add the includes after the anchor if not present."""
    full = os.path.join(SRC, path)
    src = open(full).read()
    if includes.split('\n')[0] in src:
        print(f'  {label}: already applied')
        return
    if anchor not in src:
        sys.exit(f'{label}: include anchor not found in {path}')
    src = src.replace(anchor, anchor + '\n' + includes, 1)
    open(full, 'w').write(src)
    print(f'  {label}: patched')


def main():
    os.makedirs(os.path.dirname(os.path.abspath(SRC)), exist_ok=True)

    # ---- the restricted-hybrid application (mode-forced hybrid) ----
    patch(
        'include/opus_defines.h',
        '#define OPUS_APPLICATION_RESTRICTED_CELT     2053',
        '#define OPUS_APPLICATION_RESTRICTED_CELT     2053\n'
        '#define OPUS_APPLICATION_RESTRICTED_HYBRID  2054',
        'hybrid define',
    )
    encoder = 'src/opus_encoder.c'
    ensure_include(encoder, '#include "opus_private.h"', '', 'noop')
    # The validation lists (two spellings of the check).
    src = open(os.path.join(SRC, encoder)).read()
    if 'OPUS_APPLICATION_RESTRICTED_HYBRID' not in src:
        for old in [
            '       && application != OPUS_APPLICATION_RESTRICTED_SILK\n'
            '       && application != OPUS_APPLICATION_RESTRICTED_CELT))',
            '        && application != OPUS_APPLICATION_RESTRICTED_SILK\n'
            '        && application != OPUS_APPLICATION_RESTRICTED_CELT))',
        ]:
            new = old.replace(
                'RESTRICTED_CELT))',
                'RESTRICTED_CELT\n       && application != OPUS_APPLICATION_RESTRICTED_HYBRID))')
            src = src.replace(old, new)
        old_mode = (
            '    if (st->application == OPUS_APPLICATION_RESTRICTED_SILK)\n'
            '    {\n'
            '       st->mode = MODE_SILK_ONLY;\n'
            '    } else if (st->application == OPUS_APPLICATION_RESTRICTED_LOWDELAY '
            '|| st->application == OPUS_APPLICATION_RESTRICTED_CELT)')
        new_mode = (
            '    if (st->application == OPUS_APPLICATION_RESTRICTED_SILK)\n'
            '    {\n'
            '       st->mode = MODE_SILK_ONLY;\n'
            '    } else if (st->application == OPUS_APPLICATION_RESTRICTED_HYBRID)\n'
            '    {\n'
            '       st->mode = MODE_HYBRID;\n'
            '    } else if (st->application == OPUS_APPLICATION_RESTRICTED_LOWDELAY '
            '|| st->application == OPUS_APPLICATION_RESTRICTED_CELT)')
        assert old_mode in src, 'encoder mode selection anchor'
        src = src.replace(old_mode, new_mode, 1)
        open(os.path.join(SRC, encoder), 'w').write(src)
        print('  hybrid encoder: patched')
    else:
        print('  hybrid encoder: already applied')

    patch(
        'src/opus_demo.c',
        '       else if (strcmp(argv[args], "restricted-celt")==0)\n'
        '          application = OPUS_APPLICATION_RESTRICTED_CELT;',
        '       else if (strcmp(argv[args], "restricted-celt")==0)\n'
        '          application = OPUS_APPLICATION_RESTRICTED_CELT;\n'
        '       else if (strcmp(argv[args], "restricted-hybrid")==0)\n'
        '          application = OPUS_APPLICATION_RESTRICTED_HYBRID;',
        'demo hybrid app',
    )
    patch(
        'src/opus_demo.c',
        '       opus_encoder_ctl(enc, OPUS_GET_LOOKAHEAD(&skip));',
        '       opus_encoder_ctl(enc, OPUS_GET_LOOKAHEAD(&skip));\n'
        '       if (getenv("LOOKAHEAD_DBG")) fprintf(stderr, "LOOKAHEAD %d\\n", skip);',
        'demo lookahead',
    )

    # ---- the SILK_DBG dumps (the corpus's -flags.txt) ----
    ensure_include('silk/dec_API.c', '#include "os_support.h"',
                  '#include <stdio.h>\n#include <stdlib.h>', 'dec_API includes')
    patch(
        'silk/dec_API.c',
        '        if( lostFlag == FLAG_DECODE_NORMAL ) {\n'
        '            /* Regular decoding: skip all LBRR data */\n'
        '            for( i = 0; i < channel_state[ 0 ].nFramesPerPacket; i++ ) {',
        '        if( getenv( "SILK_DBG" ) ) {\n'
        '            FILE *f = fopen( getenv( "SILK_DUMP_FILE" ) ? getenv( "SILK_DUMP_FILE" ) : "/dev/null", "a" );\n'
        '            fprintf( f, "flags nframes=%d nch=%d", channel_state[ 0 ].nFramesPerPacket, '
        'decControl->nChannelsInternal );\n'
        '            for( n = 0; n < decControl->nChannelsInternal; n++ ) {\n'
        '                fprintf( f, " ch%d vad", n );\n'
        '                for( i = 0; i < channel_state[ n ].nFramesPerPacket; i++ ) fprintf( f, " %d", '
        'channel_state[ n ].VAD_flags[ i ] );\n'
        '                fprintf( f, " lbrr" );\n'
        '                for( i = 0; i < channel_state[ n ].nFramesPerPacket; i++ ) fprintf( f, " %d", '
        'channel_state[ n ].LBRR_flags[ i ] );\n'
        '            }\n'
        '            fprintf( f, "\\n" );\n'
        '            fclose( f );\n'
        '        }\n'
        '        if( lostFlag == FLAG_DECODE_NORMAL ) {\n'
        '            /* Regular decoding: skip all LBRR data */\n'
        '            for( i = 0; i < channel_state[ 0 ].nFramesPerPacket; i++ ) {',
        'flags dump',
    )

    ensure_include('silk/decode_parameters.c', '#include "main.h"',
                  '#include <stdio.h>\n#include <stdlib.h>', 'params includes')
    patch(
        'silk/decode_parameters.c',
        '    } else {\n'
        '        silk_memset( psDecCtrl->pitchL,      0,             psDec->nb_subfr * sizeof( opus_int   ) );\n'
        '        silk_memset( psDecCtrl->LTPCoef_Q14, 0, LTP_ORDER * psDec->nb_subfr * sizeof( opus_int16 ) );\n'
        '        psDec->indices.PERIndex  = 0;\n'
        '        psDecCtrl->LTP_scale_Q14 = 0;\n'
        '    }\n'
        '}',
        '    } else {\n'
        '        silk_memset( psDecCtrl->pitchL,      0,             psDec->nb_subfr * sizeof( opus_int   ) );\n'
        '        silk_memset( psDecCtrl->LTPCoef_Q14, 0, LTP_ORDER * psDec->nb_subfr * sizeof( opus_int16 ) );\n'
        '        psDec->indices.PERIndex  = 0;\n'
        '        psDecCtrl->LTP_scale_Q14 = 0;\n'
        '    }\n'
        '\n'
        '    if( getenv( "SILK_DBG" ) ) {\n'
        '        FILE *f = fopen( getenv( "SILK_DUMP_FILE" ) ? getenv( "SILK_DUMP_FILE" ) : "/dev/null", "a" );\n'
        '        fprintf( f, "params frame=%d type=%d offset=%d interp=%d seed=%d", '
        'psDec->nFramesDecoded,\n'
        '            psDec->indices.signalType, psDec->indices.quantOffsetType,\n'
        '            psDec->indices.NLSFInterpCoef_Q2, psDec->indices.Seed );\n'
        '        if( psDec->indices.signalType == TYPE_VOICED ) {\n'
        '            fprintf( f, " lag %d contour %d per %d ltpscale %d ltpix",\n'
        '                psDec->indices.lagIndex, psDec->indices.contourIndex,\n'
        '                psDec->indices.PERIndex, psDec->indices.LTP_scaleIndex );\n'
        '            for( k = 0; k < psDec->nb_subfr; k++ ) fprintf( f, " %d", '
        'psDec->indices.LTPIndex[ k ] );\n'
        '        }\n'
        '        fprintf( f, " cb1 %d res", psDec->indices.NLSFIndices[ 0 ] );\n'
        '        for( i = 0; i < psDec->LPC_order; i++ ) fprintf( f, " %d", '
        'psDec->indices.NLSFIndices[ i + 1 ] );\n'
        '        fprintf( f, " nlsf" );\n'
        '        for( i = 0; i < psDec->LPC_order; i++ ) fprintf( f, " %d", pNLSF_Q15[ i ] );\n'
        '        fprintf( f, " a0" );\n'
        '        for( i = 0; i < psDec->LPC_order; i++ ) fprintf( f, " %d", '
        'psDecCtrl->PredCoef_Q12[ 0 ][ i ] );\n'
        '        fprintf( f, " a1" );\n'
        '        for( i = 0; i < psDec->LPC_order; i++ ) fprintf( f, " %d", '
        'psDecCtrl->PredCoef_Q12[ 1 ][ i ] );\n'
        '        fprintf( f, " gains" );\n'
        '        for( k = 0; k < psDec->nb_subfr; k++ ) fprintf( f, " %d", '
        'psDecCtrl->Gains_Q16[ k ] );\n'
        '        fprintf( f, " pitchL" );\n'
        '        for( k = 0; k < psDec->nb_subfr; k++ ) fprintf( f, " %d", '
        'psDecCtrl->pitchL[ k ] );\n'
        '        fprintf( f, "\\n" );\n'
        '        fclose( f );\n'
        '    }\n'
        '}',
        'params dump',
    )

    ensure_include('silk/NLSF_decode.c', '#include "main.h"',
                  '#include <stdio.h>\n#include <stdlib.h>', 'nlsf includes')
    patch(
        'silk/NLSF_decode.c',
        '    /* NLSF stabilization */\n'
        '    silk_NLSF_stabilize( pNLSF_Q15, psNLSF_CB->deltaMin_Q15, psNLSF_CB->order );',
        '    if( getenv( "SILK_DBG" ) ) {\n'
        '        FILE *f = fopen( getenv( "SILK_DUMP_FILE" ) ? getenv( "SILK_DUMP_FILE" ) : "/dev/null", "a" );\n'
        '        fprintf( f, "nlsf-raw" );\n'
        '        for( i = 0; i < psNLSF_CB->order; i++ ) fprintf( f, " %d", pNLSF_Q15[ i ] );\n'
        '        fprintf( f, "\\n" );\n'
        '        fclose( f );\n'
        '    }\n'
        '    /* NLSF stabilization */\n'
        '    silk_NLSF_stabilize( pNLSF_Q15, psNLSF_CB->deltaMin_Q15, psNLSF_CB->order );',
        'nlsf-raw dump',
    )
    patch(
        'silk/NLSF_decode.c',
        '    /* Predictive residual dequantizer */\n'
        '    silk_NLSF_residual_dequant( res_Q10, &NLSFIndices[ 1 ], pred_Q8, '
        'psNLSF_CB->quantStepSize_Q16, psNLSF_CB->order );',
        '    /* Predictive residual dequantizer */\n'
        '    silk_NLSF_residual_dequant( res_Q10, &NLSFIndices[ 1 ], pred_Q8, '
        'psNLSF_CB->quantStepSize_Q16, psNLSF_CB->order );\n'
        '    if( getenv( "SILK_DBG" ) ) {\n'
        '        FILE *f = fopen( getenv( "SILK_DUMP_FILE" ) ? getenv( "SILK_DUMP_FILE" ) : "/dev/null", "a" );\n'
        '        fprintf( f, "nlsf-dbg predQ8" );\n'
        '        for( i = 0; i < psNLSF_CB->order; i++ ) fprintf( f, " %d", pred_Q8[ i ] );\n'
        '        fprintf( f, " resQ10" );\n'
        '        for( i = 0; i < psNLSF_CB->order; i++ ) fprintf( f, " %d", res_Q10[ i ] );\n'
        '        fprintf( f, " step %d", psNLSF_CB->quantStepSize_Q16 );\n'
        '        fprintf( f, "\\n" );\n'
        '        fclose( f );\n'
        '    }',
        'nlsf-dbg dump',
    )

    ensure_include('silk/decode_frame.c', '#include "main.h"',
                  '#include <stdio.h>\n#include <stdlib.h>', 'core includes')
    patch(
        'silk/decode_frame.c',
        '        silk_decode_core( psDec, psDecCtrl, pOut, pulses, arch );',
        '        silk_decode_core( psDec, psDecCtrl, pOut, pulses, arch );\n'
        '        if( getenv( "SILK_DBG" ) ) {\n'
        '            FILE *f = fopen( getenv( "SILK_DUMP_FILE" ) ? getenv( "SILK_DUMP_FILE" ) : "/dev/null", "a" );\n'
        '            int q;\n'
        '            fprintf( f, "core frame=%d pulses", psDec->nFramesDecoded );\n'
        '            for( q = 0; q < psDec->frame_length; q++ ) fprintf( f, " %d", pulses[ q ] );\n'
        '            fprintf( f, " xq" );\n'
        '            for( q = 0; q < psDec->frame_length; q++ ) fprintf( f, " %d", pOut[ q ] );\n'
        '            fprintf( f, "\\n" );\n'
        '            fclose( f );\n'
        '        }',
        'core dump',
    )

    ensure_include('silk/decode_pulses.c', '#include "main.h"',
                  '#include <stdio.h>\n#include <stdlib.h>', 'pul includes')
    patch(
        'silk/decode_pulses.c',
        '    /***************************************************/\n'
        '    /* Shell decoding                                  */\n'
        '    /***************************************************/',
        '    if( getenv( "SILK_DBG" ) ) {\n'
        '        FILE *f = fopen( getenv( "SILK_DUMP_FILE" ) ? getenv( "SILK_DUMP_FILE" ) : "/dev/null", "a" );\n'
        '        int q;\n'
        '        fprintf( f, "pul rate %d iter %d sums", RateLevelIndex, iter );\n'
        '        for( q = 0; q < iter; q++ ) fprintf( f, " %d", sum_pulses[ q ] );\n'
        '        fprintf( f, " lsh" );\n'
        '        for( q = 0; q < iter; q++ ) fprintf( f, " %d", nLshifts[ q ] );\n'
        '        fprintf( f, "\\n" );\n'
        '        fclose( f );\n'
        '    }\n'
        '    /***************************************************/\n'
        '    /* Shell decoding                                  */\n'
        '    /***************************************************/',
        'pul dump',
    )

    ensure_include('silk/decode_indices.c', '#include "main.h"',
                  '#include <stdio.h>\n#include <stdlib.h>', 'ix includes')
    patch(
        'silk/decode_indices.c',
        '    /*******************************************/\n'
        '    /* Decode signal type and quantizer offset */\n'
        '    /*******************************************/',
        '    if( getenv( "SILK_DBG" ) ) {\n'
        '        FILE *f = fopen( getenv( "SILK_DUMP_FILE" ) ? getenv( "SILK_DUMP_FILE" ) : "/dev/null", "a" );\n'
        '        fprintf( f, "ix ch? frame=%d cond=%d type_ix_start\\n", FrameIndex, condCoding );\n'
        '        fclose( f );\n'
        '    }\n'
        '    /*******************************************/\n'
        '    /* Decode signal type and quantizer offset */\n'
        '    /*******************************************/',
        'ix entry dump',
    )

    ensure_include('silk/resampler.c', '#include "resampler_private.h"',
                  '#include <stdio.h>\n#include <stdlib.h>', 'resample includes')
    patch(
        'silk/resampler.c',
        '    /* Copy to delay buffer */\n'
        '    silk_memcpy( S->delayBuf, &in[ inLen - S->inputDelay ], S->inputDelay * '
        'sizeof( opus_int16 ) );\n'
        '\n'
        '    return 0;\n'
        '}',
        '    /* Copy to delay buffer */\n'
        '    silk_memcpy( S->delayBuf, &in[ inLen - S->inputDelay ], S->inputDelay * '
        'sizeof( opus_int16 ) );\n'
        '    if( getenv( "SILK_DBG" ) ) {\n'
        '        FILE *f = fopen( getenv( "SILK_DUMP_FILE" ) ? getenv( "SILK_DUMP_FILE" ) : "/dev/null", "a" );\n'
        '        static int call = 0;\n'
        '        int q;\n'
        '        fprintf( f, "resample call=%d inlen %d delay %d ratio %d in0", call, inLen, '
        'S->inputDelay, S->invRatio_Q16 );\n'
        '        for( q = 0; q < 12; q++ ) fprintf( f, " %d", in[ q ] );\n'
        '        fprintf( f, " out" );\n'
        '        for( q = 0; q < 1000; q++ ) fprintf( f, " %d", out[ q ] );\n'
        '        fprintf( f, "\\n" );\n'
        '        fclose( f );\n'
        '        call++;\n'
        '    }\n'
        '    return 0;\n'
        '}',
        'resample dump',
    )

    ensure_include('src/opus_decoder.c', '#include "opus_private.h"',
                  '#include <stdio.h>\n#include <stdlib.h>', 'opus_decoder includes')
    patch(
        'src/opus_decoder.c',
        '      int celt_frame_size = IMIN(F20, frame_size);',
        '      int celt_frame_size = IMIN(F20, frame_size);\n'
        '      if( getenv( "SYN_DBG" ) ) {\n'
        '         FILE *f = fopen( getenv( "SILK_DUMP_FILE" ) ? getenv( "SILK_DUMP_FILE" ) : "/dev/null", "a" );\n'
        '         fprintf( f, "opuscelt frame_size %d celt_frame_size %d mode %d\\n", frame_size, '
        'celt_frame_size, mode );\n'
        '         fclose( f );\n'
        '      }',
        'opuscelt dump',
    )

    print('done')


if __name__ == '__main__':
    main()
