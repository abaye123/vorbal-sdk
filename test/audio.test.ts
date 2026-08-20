import { describe, expect, it } from 'vitest'
import { UrlAudioSource, flatten, isSpeechSpec } from '../src/index.js'
import { EdgeTtsAudioSource } from '../src/tts.js'
import type { AudioSpec, SpeechSpec } from '../src/index.js'

/**
 * `AudioSource` is the seam between "the sentence I want played" and "a public
 * WAV URL". The behaviour that matters is ordering, because a prompt list read
 * out of order is a menu that says the wrong things, and refusing to synthesise
 * silently, because a caller hearing nothing is far harder to diagnose than a
 * throw at the call site.
 */

/** Stands in for a speech engine, without touching the network. */
const speak = (spec: SpeechSpec) => `https://tts.test/${encodeURIComponent(spec.text)}.wav`

describe('flatten', () => {
  it('accepts a single URL', async () => {
    await expect(flatten('https://a.test/one.wav', speak)).resolves.toEqual(['https://a.test/one.wav'])
  })

  it('preserves order through arbitrary nesting', async () => {
    const spec: AudioSpec = [
      'https://a.test/chime.wav',
      [{ text: 'first' }, ['https://a.test/mid.wav', { text: 'second' }]],
      'https://a.test/menu.wav',
    ]

    // Depth is an implementation detail of how the caller happened to build the
    // list; the caller hears one flat playlist in source order.
    await expect(flatten(spec, speak)).resolves.toEqual([
      'https://a.test/chime.wav',
      'https://tts.test/first.wav',
      'https://a.test/mid.wav',
      'https://tts.test/second.wav',
      'https://a.test/menu.wav',
    ])
  })

  it('returns nothing for an empty list', async () => {
    await expect(flatten([], speak)).resolves.toEqual([])
  })

  it('accepts a synchronous speak callback', async () => {
    await expect(flatten({ text: 'hello' }, (s) => `sync:${s.text}`)).resolves.toEqual(['sync:hello'])
  })
})

describe('isSpeechSpec', () => {
  it('recognises a spec by its text field', () => {
    expect(isSpeechSpec({ text: 'hello' })).toBe(true)
    expect(isSpeechSpec({ text: 'hello', voice: 'he-IL-AvriNeural' })).toBe(true)
  })

  it('rejects everything that is not one', () => {
    expect(isSpeechSpec('https://a.test/x.wav')).toBe(false)
    expect(isSpeechSpec(null)).toBe(false)
    expect(isSpeechSpec(undefined)).toBe(false)
    expect(isSpeechSpec([])).toBe(false)
    expect(isSpeechSpec({})).toBe(false)
    // A non-string `text` is the shape a JSON payload arrives in when the field
    // was a number, and treating it as speech would fail much later.
    expect(isSpeechSpec({ text: 42 })).toBe(false)
  })
})

describe('UrlAudioSource', () => {
  it('passes URLs through, flattening as it goes', async () => {
    const source = new UrlAudioSource()

    await expect(source.resolve('https://a.test/one.wav')).resolves.toEqual(['https://a.test/one.wav'])
    await expect(source.resolve([['https://a.test/one.wav'], 'https://a.test/two.wav'])).resolves.toEqual([
      'https://a.test/one.wav',
      'https://a.test/two.wav',
    ])
  })

  it('refuses to speak, and says what to use instead', async () => {
    const source = new UrlAudioSource()

    // Silently resolving to an empty list would play nothing, and "the caller
    // heard silence" is the hardest class of bug to trace back here.
    await expect(source.resolve({ text: 'hello' })).rejects.toThrow(TypeError)
    await expect(source.resolve({ text: 'hello' })).rejects.toThrow(/EdgeTtsAudioSource/)
  })

  it('quotes the offending text so the failing prompt is identifiable', async () => {
    const source = new UrlAudioSource()

    await expect(source.resolve([{ text: 'press one for sales' }])).rejects.toThrow(/press one for sales/)
  })
})

describe('EdgeTtsAudioSource', () => {
  const options = { cacheDir: './.tmp-tts', publicBaseUrl: 'https://cdn.test/tts' }

  it('requires somewhere to write and somewhere to serve from', () => {
    // Both are needed before anything can be synthesised, and a missing one
    // would otherwise surface as an unservable URL much later.
    expect(() => new EdgeTtsAudioSource({ ...options, cacheDir: '' })).toThrow(/cacheDir/)
    expect(() => new EdgeTtsAudioSource({ ...options, publicBaseUrl: '' })).toThrow(/publicBaseUrl/)
  })

  it('rejects empty text before reaching the engine', async () => {
    const source = new EdgeTtsAudioSource(options)

    await expect(source.speak({ text: '   ' })).rejects.toThrow(/empty/)
  })

  it('passes plain URLs through without synthesising anything', async () => {
    const source = new EdgeTtsAudioSource(options)

    // A mixed playlist is the common case, and the URL half of it must not
    // depend on the speech engine being reachable.
    await expect(source.resolve(['https://a.test/one.wav', 'https://a.test/two.wav'])).resolves.toEqual([
      'https://a.test/one.wav',
      'https://a.test/two.wav',
    ])
  })
})
