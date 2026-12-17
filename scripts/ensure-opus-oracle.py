#!/usr/bin/env python3
"""
Ensure the instrumented libopus oracle is built: clone (pinned
revision) -> instrument -> cmake -> gcc-link opus_demo.

Everything lives under .corpus/opus-src (gitignored); nothing is
expected to pre-exist. Idempotent: an existing opus_demo is reused,
a half-built tree is reset and rebuilt. The corpus script calls this
automatically — you only run it by hand to force a rebuild.
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
SRC = os.path.join(REPO, '.corpus', 'opus-src')
BUILD = os.path.join(SRC, 'build')
DEMO = os.path.join(BUILD, 'opus_demo')

# The master revision the corpus + tests were verified against.
REV = '8d6e81c'
REPOS = [
    'https://gitlab.xiph.org/xiph/opus.git',
    'https://github.com/xiph/opus.git',
]


def sh(cmd, **kw):
    subprocess.run(cmd, check=True, **kw)


def main():
    if os.path.exists(DEMO):
        print(DEMO)
        return

    os.makedirs(os.path.dirname(SRC), exist_ok=True)
    if not os.path.exists(os.path.join(SRC, '.git')):
        for repo in REPOS:
            try:
                sh(['git', 'clone', repo, SRC])
                break
            except subprocess.CalledProcessError:
                continue
        else:
            sys.exit(f'could not clone libopus (tried: {", ".join(REPOS)})')
    else:
        # Reset instrumentation dirt from a previous partial build.
        sh(['git', '-C', SRC, 'checkout', '--', '.'])

    try:
        sh(['git', '-C', SRC, 'checkout', REV])
    except subprocess.CalledProcessError:
        sh(['git', '-C', SRC, 'fetch', 'origin'])
        sh(['git', '-C', SRC, 'checkout', REV])

    sh(['python3', os.path.join(HERE, 'instrument-oracle.py'), SRC])
    sh(['cmake', '-S', SRC, '-B', BUILD])
    sh(['cmake', '--build', BUILD, '-j', str(os.cpu_count() or 4)])
    sh(
        [
            'gcc', '-O2', '-o', DEMO,
            'src/opus_demo.c',
            '-Iinclude', '-Icelt', '-Isilk', '-Ibuild',
            'build/libopus.a', '-lm',
        ],
        cwd=SRC,
    )
    print(DEMO)


if __name__ == '__main__':
    main()
