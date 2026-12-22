#!/usr/bin/env python3
"""Generates src/lib/avc/cavlc-tables.ts from the H.264 spec markdown
(§9.2, Tables 9-5/9-7/9-8/9-9a/9-10) — transcribed by the SCRIPT, not
by hand. The spec markdown comes from the codecs-in-markdown
repository, cached under /tmp/opencode/h264-spec.

Usage: python3 scripts/gen-avc-cavlc-tables.py [spec-dir]
"""
import os
import sys

SPEC = "9.2_CAVLC_parsing_process_for_transform_coefficient_levels.md"
SPEC_EG = "9.1_Parsing_process_for_Exp-Golomb_codes.md"


def clean(s: str) -> str:
    return s.replace("<br>", "").strip()


def parse_bits(s: str) -> tuple[int, int]:
    bits = clean(s).replace(" ", "")
    return int(bits, 2), len(bits)


def cells_of(line: str) -> list[str]:
    return [clean(c) for c in line.strip().strip("|").split("|")]


def is_code(s: str) -> bool:
    return s != "" and s != "-" and set(s.replace(" ", "")) <= {"0", "1"}


def main() -> None:
    spec_dir = sys.argv[1] if len(sys.argv) > 1 else "/tmp/opencode/h264-spec"
    text = open(os.path.join(spec_dir, SPEC)).read()

    token: dict[str, list[tuple[int, int, int, int]]] = {}
    tz: dict[int, list[tuple[int, int, int]]] = {k: [] for k in range(1, 16)}
    tz_chroma2: dict[int, list[tuple[int, int, int]]] = {k: [] for k in range(1, 4)}
    run: dict[int, list[tuple[int, int, int]]] = {k: [] for k in range(1, 8)}

    section: str | None = None
    for raw in text.split("\n"):
        line = raw.strip()
        # Section tracking by the bolded table titles.
        for marker, name in [
            ("Table 9-5", "token"),
            ("Table 9-7", "tz7"),
            ("Table 9-8", "tz8"),
            ("Table 9-9", "chroma2"),
            ("Table 9-10", "run"),
        ]:
            if line.startswith(f"**{marker}"):
                section = name
        if not line.startswith("|"):
            continue
        cells = cells_of(line)

        if section == "token" and len(cells) == 8:
            if not (cells[0].isdigit() and cells[1].isdigit()):
                continue
            t1s, total = int(cells[0]), int(cells[1])
            for col, name in zip(range(2, 8), ["01", "23", "4p", "8p", "m1", "m2"]):
                c = cells[col]
                if c == "-" or c == "":
                    continue
                if not is_code(c):
                    continue
                value, length = parse_bits(c)
                token.setdefault(name, []).append((value, length, t1s, total))

        elif section == "tz7" and len(cells) == 8 and cells[0].isdigit():
            # [totalZeros, code(idx1) … code(idx7)]; '-' = not available.
            z = int(cells[0])
            for k in range(1, 8):
                if is_code(cells[k]):
                    value, length = parse_bits(cells[k])
                    tz[k].append((value, length, z))

        elif section == "tz8" and len(cells) == 9 and cells[0].isdigit():
            # [totalZeros, code(idx8) … code(idx15)].
            z = int(cells[0])
            for k in range(1, 9):
                if is_code(cells[k]):
                    value, length = parse_bits(cells[k])
                    tz[7 + k].append((value, length, z))

        elif section == "chroma2" and len(cells) == 4 and cells[0].isdigit():
            # (a) 2x2: [totalZeros, code(idx1..3)] — tzVlcIndex is
            # totalCoeff 1..3; each column is a VLC.
            z = int(cells[0])
            for k in (1, 2, 3):
                if is_code(cells[k]):
                    value, length = parse_bits(cells[k])
                    tz_chroma2[k].append((value, length, z))

        elif section == "run" and len(cells) == 8 and cells[0].isdigit():
            # [runBefore, code(zerosLeft1) … code(zerosLeft7)]; '-' = NA.
            rb = int(cells[0])
            for k in range(1, 8):
                if is_code(cells[k]):
                    value, length = parse_bits(cells[k])
                    run[k].append((value, length, rb))

    out = []
    out.append("/**")
    out.append(" * CAVLC's VLC tables — GENERATED from the H.264 spec markdown by")
    out.append(" * scripts/gen-avc-cavlc-tables.py (do not edit by hand).")
    out.append(" */")
    out.append("")
    for name, title in [
        ("01", "0 <= nC < 2"),
        ("23", "2 <= nC < 4"),
        ("4p", "4 <= nC < 8"),
        ("8p", "nC >= 8"),
        ("m1", "nC == -1 (chroma DC)"),
        ("m2", "nC == -2 (chroma DC)"),
    ]:
        entries = token.get(name, [])
        out.append(f"/** Table 9-5, the {title} column: [code, codeBits, trailingOnes, totalCoeff]. */")
        out.append(f"export const TOKEN_{name}: readonly (readonly [number, number, number, number])[] = [")
        for value, length, t1s, total in entries:
            out.append(f"  [{value}, {length}, {t1s}, {total}],")
        out.append("]")
        out.append("")
    out.append("/** total_zeros (Tables 9-7/9-8) per tzVlcIndex (= totalCoeff):")
    out.append(" *  [code, codeBits, totalZeros]. */")
    out.append("export const TOTAL_ZEROS: readonly (readonly (readonly [number, number, number])[])[] = [")
    for k in range(0, 16):
        entries = tz.get(k, [])
        body = ", ".join(f"[{v}, {l}, {z}]" for v, l, z in entries)
        out.append(f"  [{body}], // totalCoeff {k}")
    out.append("]")
    out.append("")
    out.append("/** Chroma-DC 2×2 total_zeros (Table 9-9a), by totalCoeff 1-3:")
    out.append(" *  [code, codeBits, totalZeros]. */")
    out.append("export const TOTAL_ZEROS_CHROMA_DC: readonly (readonly (readonly [number, number, number])[])[] = [")
    out.append("  [], // totalCoeff 0 — no total_zeros read")
    for k in range(1, 4):
        entries = tz_chroma2.get(k, [])
        body = ", ".join(f"[{v}, {l}, {z}]" for v, l, z in entries)
        out.append(f"  [{body}], // totalCoeff {k}")
    out.append("]")
    out.append("")
    out.append("/** run_before (Table 9-10) by zerosLeft 1..6, >6: [code, codeBits, runBefore]. */")
    out.append("export const RUN_BEFORE: readonly (readonly (readonly [number, number, number])[])[] = [")
    for k in range(0, 8):
        entries = run.get(k, [])
        body = ", ".join(f"[{v}, {l}, {r}]" for v, l, r in entries)
        out.append(f"  [{body}], // zerosLeft {k if k <= 6 else '>6'}")
    out.append("]")
    # ---- Table 9-4(a): coded_block_pattern — codeNum -> CBP, the
    # intra AND inter columns (chromaArrayType 1/2). The CBP packs
    # luma (bits 0-3) + chroma (bits 4-5).
    cbp: list[tuple[int, int]] = []
    cbp_inter: list[tuple[int, int]] = []
    eg_text = open(os.path.join(spec_dir, SPEC_EG)).read()
    section = None
    for raw in eg_text.split("\n"):
        line = raw.strip()
        if line.startswith("**Table 9-4"):
            if section == "cbp":
                break  # the (b) variant (monochrome/4:4:4) — not needed
            section = "cbp"
            continue
        if section == "cbp" and line.startswith("|"):
            cells = [c.strip().replace("**", "") for c in line.strip("|").split("|")]
            if len(cells) == 3 and cells[0].isdigit():
                cbp.append((int(cells[0]), int(cells[1])))
                cbp_inter.append((int(cells[0]), int(cells[2])))
    # Dedup in FILE order (Table (a) precedes (b); a sort-then-dedup
    # would let (b)'s smaller values win the duplicate codeNums).
    def dedup(pairs: list[tuple[int, int]]) -> list[tuple[int, int]]:
        d: dict[int, int] = {}
        for code, value in pairs:
            d.setdefault(code, value)
        return sorted(d.items())
    cbp = dedup(cbp)
    cbp_inter = dedup(cbp_inter)
    out.append("")
    out.append("/** Table 9-4(a), me(v): codeNum -> CBP for Intra_4x4/8x8.")
    out.append(" *  CBP packs luma (bits 0-3) + chroma (bits 4-5). */")
    out.append("export const CBP_INTRA: readonly number[] = [")
    for code, value in cbp:
        out.append(f"  {value}, // codeNum {code}")
    out.append("]")
    out.append("")
    out.append("/** Table 9-4(a), me(v): codeNum -> CBP for inter")
    out.append(" *  macroblocks (the Inter column). */")
    out.append("export const CBP_INTER: readonly number[] = [")
    for code, value in cbp_inter:
        out.append(f"  {value}, // codeNum {code}")
    out.append("]")

    dst = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "lib", "avc", "cavlc-tables.ts")
    open(dst, "w").write("\n".join(out))
    print(
        f"wrote {dst}: tokens "
        + ", ".join(f"{name}={len(token.get(name, []))}" for name in ["01", "23", "4p", "8p", "m1", "m2"])
        + f"; tz {[len(tz[k]) for k in range(1, 16)]}; chroma2 {sorted(tz_chroma2)}; run {[len(run[k]) for k in range(1, 8)]}"
        + f"; cbp {len(cbp)} entries"
    )


if __name__ == "__main__":
    main()
