from pathlib import Path
import os
import shutil
import subprocess
import tempfile

repo = Path(os.environ.get('BROKER_WIRE_VERIFY_REPO', Path(__file__).resolve().parents[4]))
base = Path(tempfile.mkdtemp(prefix='hobo-wire-mutants-'))
scratch = base / 'broker'
shutil.copytree(repo / 'packages/economics/broker', scratch, ignore=shutil.ignore_patterns('node_modules', 'dist', '.turbo', 'coverage'))
(scratch / 'node_modules').symlink_to(repo / 'packages/economics/broker/node_modules', target_is_directory=True)
(scratch / 'tsconfig.json').unlink()
config = Path(__file__).resolve().parents[1] / 'models/vitest.config.mts'
source = scratch / 'src/yard-placement/wire.ts'
original = source.read_text()
parser = scratch / 'src/yard-placement/request-boundary.ts'
parser_original = parser.read_text()

cases = [
    ('unknown', 'if (!Buffer.from(withUnknown).equals(Buffer.from(withoutUnknown)))', 'if (false && !Buffer.from(withUnknown).equals(Buffer.from(withoutUnknown)))', 'refuses unknown root'),
    ('duplicate-labels', 'if (labels.has(key)) throw new TypeError("duplicate placement label");', '', 'rejects incomplete or ambiguous value encodings'),
    ('property-text', '!isJsonObject(properties) ||\n\t\tJSON.stringify(properties) !== propertiesJson', '!isJsonObject(properties)', 'rejects incomplete or ambiguous value encodings'),
    ('residency', '\t\t\tparseYardResidencyTag(entry);', '\t\t\t/* omit preflight */', 'refuses invalid residency even when the digest matches'),
    ('canonical', '!canonicalLists(json) || ', '', 'refuses noncanonical wire fields'),
    ('digest', 'contentHashOf(request) !== wire.request_digest', 'false', 'refuses old, incomplete'),
]

def run(pattern):
    return subprocess.run([
        'node', str(repo / 'node_modules/vitest/vitest.mjs'), 'run',
        'test/yard-request-wire.test.ts', '--root', str(scratch), '--config', str(config),
        '--maxWorkers=1', '--no-file-parallelism', '-t', pattern,
    ], cwd=repo, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=180)

try:
    for name, before, after, pattern in cases:
        target = parser if name in {'duplicate-labels', 'residency'} else source
        target_original = parser_original if target == parser else original
        if target_original.count(before) != 1:
            raise RuntimeError(f'{name}: expected exactly one source match')
        control = run(pattern)
        if control.returncode != 0 or 'Test Files  1 passed' not in control.stdout:
            raise RuntimeError(f'{name} control failed: {control.stdout[-5000:]}')
        print(f'Control passed: {name}', flush=True)
        target.write_text(target_original.replace(before, after))
        result = run(pattern)
        if result.returncode == 0 or 'FAIL  test/yard-request-wire.test.ts >' not in result.stdout or 'Failed Suites' in result.stdout:
            raise RuntimeError(f'{name} expected assertion failure missing: {result.stdout[-5000:]}')
        print(f'Expected real-code failure: {name}', flush=True)
        source.write_text(original)
        parser.write_text(parser_original)
finally:
    shutil.rmtree(base)
