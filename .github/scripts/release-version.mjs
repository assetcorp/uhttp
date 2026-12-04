import { readFileSync } from 'node:fs'
import semver from 'semver'

const { VERSION: input, DIST_TAG: tag } = process.env
const current = JSON.parse(readFileSync('packages/ts/package.json', 'utf8')).version
const version = ['patch', 'minor', 'major'].includes(input) ? semver.inc(current, input) : input

if (!version || semver.valid(version) !== version || semver.lt(version, current)) {
  throw new Error('Use patch, minor, major, or an exact npm version at or above the current package version.')
}
const expectedTag = semver.prerelease(version) === null ? 'latest' : 'next'
if (tag !== expectedTag) throw new Error(`Version ${version} requires the ${expectedTag} dist-tag.`)
console.log(`version=${version}`)
