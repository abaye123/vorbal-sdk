#!/usr/bin/env node
/**
 * Contract drift check.
 *
 * Downloads the published OpenAPI document and compares a distilled fingerprint
 * of it against the snapshot committed under `contract/`. Any change to a path,
 * a request body field, a header or an enum shows up as a readable diff and
 * fails the run.
 *
 * This exists because the contract moves faster than a normal release cycle.
 * Within two days of writing this library the media-asset endpoints were
 * removed in favour of plain URLs, and the correlation id moved from the
 * request body to the `Operation-Id` header. Both were breaking, and the second
 * surfaced only as `400 Invalid request body` on answering a call.
 *
 * Usage:
 *   node scripts/check-contract.mjs            compare, exit 1 on drift
 *   node scripts/check-contract.mjs --update   accept the current contract
 *
 * Both take `--spec management` to check the Management API, which
 * `@abaye123/vorbal-sdk/management` wraps, against its own snapshot instead. Without it
 * the Voice API is checked, as before.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/*
 * Since 2026-11-30 the platform lives under `vorbal.io`, and the documentation
 * splits its contract into three documents: the Voice API this library wraps,
 * the Management API and the Restricted API. The old `openapi.json` URL now
 * serves an HTML page that links to the three, so it is not a spec any more.
 *
 * The Restricted API is deliberately not one of the choices: it needs approval
 * from Vorbal and the library does not wrap it.
 */
const SPECS = {
  voice: {
    snapshot: 'openapi-fingerprint.json',
    url: process.env.VOICE_OPENAPI_URL ?? 'https://docs.vorbal.io/openapi/voice-api.json',
  },
  management: {
    snapshot: 'management-fingerprint.json',
    url: process.env.MANAGEMENT_OPENAPI_URL ?? 'https://docs.vorbal.io/openapi/management-api.json',
  },
}

const specFlag = process.argv.indexOf('--spec')
const specName = specFlag === -1 ? 'voice' : process.argv[specFlag + 1]
if (!Object.hasOwn(SPECS, specName ?? '')) {
  console.error(`Unknown --spec ${specName}. Choose one of: ${Object.keys(SPECS).join(', ')}`)
  process.exit(2)
}
const SNAPSHOT = join(ROOT, 'contract', SPECS[specName].snapshot)
const SPEC_URL = SPECS[specName].url

const update = process.argv.includes('--update')

/**
 * Reduces the spec to the parts a client actually depends on.
 *
 * Descriptions and examples are dropped deliberately: they change constantly
 * and a diff full of prose edits trains people to ignore the check.
 */
function fingerprint(spec) {
  const resolve = (node, seen = new Set()) => {
    if (node === null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((item) => resolve(item, seen))
    if (typeof node.$ref === 'string') {
      if (seen.has(node.$ref)) return { $circular: true }
      let target = spec
      for (const part of node.$ref.replace(/^#\//, '').split('/')) target = target?.[part]
      return resolve(target, new Set([...seen, node.$ref]))
    }
    const out = {}
    for (const [key, value] of Object.entries(node)) {
      if (key === 'description' || key === 'example' || key === 'examples' || key === 'title') continue
      out[key] = resolve(value, seen)
    }
    return out
  }

  /** Field names and their types, sorted so key order never causes a false diff. */
  const shapeOf = (schema, depth = 0) => {
    if (!schema || depth > 6) return null
    if (schema.oneOf || schema.anyOf) {
      return { variants: (schema.oneOf ?? schema.anyOf).map((v) => shapeOf(v, depth + 1)) }
    }
    if (schema.type === 'array') return { array: shapeOf(schema.items, depth + 1) }
    if (schema.type === 'object' && schema.properties) {
      const fields = {}
      for (const name of Object.keys(schema.properties).sort()) {
        fields[name] = shapeOf(schema.properties[name], depth + 1)
      }
      return { required: [...(schema.required ?? [])].sort(), fields }
    }
    const type = Array.isArray(schema.type) ? schema.type.join('|') : (schema.type ?? 'any')
    return schema.enum ? `${type}[${[...schema.enum].sort().join(',')}]` : type
  }

  const operations = {}
  for (const [path, methods] of Object.entries(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(methods)) {
      if (typeof operation !== 'object' || !operation.operationId) continue
      const resolved = resolve(operation)
      const params = (resolved.parameters ?? [])
        .map((p) => `${p.in}:${p.name}${p.required ? '*' : ''}`)
        .sort()
      const bodySchema = resolved.requestBody?.content?.['application/json']?.schema
      operations[`${method.toUpperCase()} ${path}`] = {
        operationId: operation.operationId,
        params,
        body: bodySchema ? shapeOf(bodySchema) : null,
      }
    }
  }

  return {
    servers: (spec.servers ?? []).map((s) => s.url),
    security: Object.keys(spec.components?.securitySchemes ?? {}).sort(),
    operations: Object.fromEntries(Object.entries(operations).sort(([a], [b]) => a.localeCompare(b))),
  }
}

/** Walks two fingerprints and reports every difference in a readable form. */
function diff(before, after, path = '') {
  const changes = []
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])

  for (const key of [...keys].sort()) {
    const here = path ? `${path}.${key}` : key
    const a = before?.[key]
    const b = after?.[key]

    if (a === undefined) {
      changes.push({ kind: 'added', path: here, after: b })
    } else if (b === undefined) {
      changes.push({ kind: 'removed', path: here, before: a })
    } else if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null) {
      changes.push(...diff(a, b, here))
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      changes.push({ kind: 'changed', path: here, before: a, after: b })
    }
  }
  return changes
}

const response = await fetch(SPEC_URL, { headers: { 'Cache-Control': 'no-cache' } })
if (!response.ok) {
  console.error(`Could not download the spec: HTTP ${response.status}`)
  process.exit(2)
}
// A moved spec has answered with an HTML page and a `200`, which used to crash
// the parse with a stack trace that said nothing about the move.
const text = await response.text()
let spec
try {
  spec = JSON.parse(text)
} catch {
  console.error(
    `The spec URL did not return JSON (Content-Type: ${response.headers.get('content-type') ?? 'none'}).\n` +
      `It may have moved. Fetched: ${response.url || SPEC_URL}`,
  )
  process.exit(2)
}
const current = fingerprint(spec)

if (update || !existsSync(SNAPSHOT)) {
  mkdirSync(dirname(SNAPSHOT), { recursive: true })
  writeFileSync(SNAPSHOT, JSON.stringify(current, null, 2) + '\n', 'utf8')
  console.log(existsSync(SNAPSHOT) ? `Snapshot written to ${SNAPSHOT}` : 'Snapshot created')
  process.exit(0)
}

const saved = JSON.parse(readFileSync(SNAPSHOT, 'utf8'))
const changes = diff(saved, current)

if (changes.length === 0) {
  console.log(`Contract unchanged: ${Object.keys(current.operations).length} operations match the snapshot.`)
  process.exit(0)
}

console.error(`The published contract has drifted in ${changes.length} place(s):\n`)
for (const change of changes) {
  const show = (value) => (typeof value === 'object' ? JSON.stringify(value) : String(value))
  if (change.kind === 'added') console.error(`  + ${change.path}\n      ${show(change.after)}`)
  else if (change.kind === 'removed') console.error(`  - ${change.path}\n      was ${show(change.before)}`)
  else console.error(`  ~ ${change.path}\n      ${show(change.before)}  ->  ${show(change.after)}`)
}
console.error(
  '\nReview each change, update the client where needed, then accept the new contract with:\n' +
    `  npm run check:contract -- --update${specName === 'voice' ? '' : ` --spec ${specName}`}\n` +
    '\nThe changelog is the most reliable source; the OpenAPI document has lagged it by a day or more:\n' +
    '  https://docs.vorbal.io/api/api-changelog.md',
)
process.exit(1)
