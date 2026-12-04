import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const { VERSION: version, DIST_TAG: tag, DRY_RUN: dryRun } = process.env
if (dryRun !== 'true' && dryRun !== 'false') throw new Error('Set DRY_RUN to true or false.')
if (tag !== 'next' && tag !== 'latest') throw new Error('Set DIST_TAG to next or latest.')

const directory = mkdtempSync(join(tmpdir(), 'uhttp-stage-'))
try {
  const output = execFileSync('pnpm', ['pack', '--pack-destination', directory, '--json'], {
    cwd: 'packages/ts',
    encoding: 'utf8',
  })
  const packed = JSON.parse(output)
  if (packed.name !== '@delali/uhttp' || packed.version !== version) {
    throw new Error(`Expected @delali/uhttp@${version}. pnpm packed ${packed.name}@${packed.version}.`)
  }
  const args = [
    'stage',
    'publish',
    join(directory, basename(packed.filename)),
    '--tag',
    tag,
    '--access',
    'public',
    '--provenance',
  ]
  if (dryRun === 'true') args.push('--dry-run')
  console.log(`npm ${args.join(' ')}`)
  execFileSync(resolve('node_modules/.bin/npm'), args, { stdio: 'inherit' })
} finally {
  rmSync(directory, { recursive: true, force: true })
}
