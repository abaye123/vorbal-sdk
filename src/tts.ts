import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { flatten, type AudioSource, type AudioSpec, type SpeechSpec } from './audio.js'

/**
 * Speech synthesis using the Microsoft Edge read-aloud voices.
 *
 * Free, no API key, and it has genuinely good Hebrew voices, which is why it is
 * the default here. It is an unofficial endpoint: fine for internal tools and
 * prototypes, worth replacing with a contracted provider for anything you
 * depend on commercially.
 *
 * Two conversions happen behind the scenes:
 *
 *  - the engine only emits MP3 and Opus, while the platform plays WAV only, so
 *    ffmpeg transcodes every clip
 *  - output is resampled to 8 kHz mono, the telephony format the platform
 *    records in anyway, which also keeps the files small
 *
 * Results are cached by a hash of the text and voice settings, so repeating a
 * prompt costs nothing and the URL stays stable between restarts.
 *
 * Requires the optional peers `msedge-tts` and `ffmpeg-static`:
 *
 * ```bash
 * npm install msedge-tts ffmpeg-static
 * ```
 */

export interface EdgeTtsOptions {
  /** Directory for generated WAV files. Created if missing. */
  cacheDir: string
  /**
   * Public base URL that serves `cacheDir`.
   *
   * The platform fetches each file at the moment it plays it, so this must stay
   * reachable for the life of the call. Serving it from the same public address
   * as your webhook endpoint is the simplest arrangement.
   */
  publicBaseUrl: string
  /** Default voice, for example `he-IL-AvriNeural` or `en-US-AriaNeural`. */
  voice?: string
  /** Defaults to 8000, matching the platform's own recording format. */
  sampleRate?: number
  /** Absolute path to an ffmpeg binary. Defaults to the `ffmpeg-static` one. */
  ffmpegPath?: string
}

export class EdgeTtsAudioSource implements AudioSource {
  #cacheDir: string
  #publicBaseUrl: string
  #voice: string
  #sampleRate: number
  #ffmpegPath: string | undefined
  #inflight = new Map<string, Promise<string>>()

  constructor(options: EdgeTtsOptions) {
    if (!options.cacheDir) throw new TypeError('cacheDir is required')
    if (!options.publicBaseUrl) throw new TypeError('publicBaseUrl is required')
    this.#cacheDir = options.cacheDir
    this.#publicBaseUrl = options.publicBaseUrl.replace(/\/+$/, '')
    this.#voice = options.voice ?? 'he-IL-AvriNeural'
    this.#sampleRate = options.sampleRate ?? 8000
    this.#ffmpegPath = options.ffmpegPath
  }

  resolve(spec: AudioSpec): Promise<string[]> {
    return flatten(spec, (speech) => this.speak(speech))
  }

  /** Synthesises one sentence and returns its public URL. */
  async speak(spec: SpeechSpec): Promise<string> {
    const text = spec.text.trim()
    if (!text) throw new TypeError('speak(): the text is empty')

    const voice = spec.voice ?? this.#voice
    const key = createHash('sha256')
      .update(
        JSON.stringify([text, voice, spec.rate ?? '', spec.pitch ?? '', spec.volume ?? '', this.#sampleRate]),
      )
      .digest('hex')
      .slice(0, 20)

    const filename = `${key}.wav`
    const path = join(this.#cacheDir, filename)
    const url = `${this.#publicBaseUrl}/${encodeURIComponent(filename)}`

    if (await exists(path)) return url

    // Two calls for the same sentence must not race each other onto one file.
    const running = this.#inflight.get(key)
    if (running) return running

    const work = this.#synthesise({ ...spec, text, voice }, path)
      .then(() => url)
      .finally(() => this.#inflight.delete(key))

    this.#inflight.set(key, work)
    return work
  }

  async #synthesise(spec: SpeechSpec & { voice: string }, targetPath: string): Promise<void> {
    const { MsEdgeTTS, OUTPUT_FORMAT } = await loadEdgeTts()
    await mkdir(this.#cacheDir, { recursive: true })

    const mp3Path = `${targetPath}.mp3.part`
    const wavPath = `${targetPath}.part`

    const tts = new MsEdgeTTS()
    await tts.setMetadata(spec.voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3, {})

    const prosody: Record<string, string> = {}
    if (spec.rate) prosody.rate = spec.rate
    if (spec.pitch) prosody.pitch = spec.pitch
    if (spec.volume) prosody.volume = spec.volume

    try {
      const { audioStream } = tts.toStream(escapeXml(spec.text), prosody)
      await pipeline(audioStream, createWriteStream(mp3Path))

      const produced = await stat(mp3Path).catch(() => null)
      if (!produced || produced.size === 0) {
        throw new Error(
          'The speech service returned no audio. Check that the voice name exists and that ' +
            'no network filter is blocking the connection to Microsoft Edge TTS.',
        )
      }

      await this.#toWav(mp3Path, wavPath)
      await rename(wavPath, targetPath)
    } finally {
      await unlink(mp3Path).catch(() => {})
      await unlink(wavPath).catch(() => {})
      tts.close?.()
    }
  }

  async #toWav(input: string, output: string): Promise<void> {
    const ffmpeg = this.#ffmpegPath ?? (await loadFfmpegPath())
    // prettier-ignore
    // Each flag stays on a line with its value; one argument per line would
    // make the command far harder to read against ffmpeg's documentation.
    await run(ffmpeg, [
      '-y',
      '-i', input,
      '-ac', '1',
      '-ar', String(this.#sampleRate),
      '-acodec', 'pcm_s16le',
      '-f', 'wav',
      output,
    ])
  }
}

/**
 * The text is interpolated into an SSML template by the engine, so it has to be
 * escaped. Without this a sentence containing `&` or `<` breaks the whole
 * request and comes back as silence.
 */
function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

async function exists(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null)
  return Boolean(info && info.size > 0)
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr.slice(-400)}`))
    })
  })
}

/* eslint-disable @typescript-eslint/no-explicit-any */

async function loadEdgeTts(): Promise<any> {
  try {
    return await import('msedge-tts')
  } catch {
    throw new Error(
      "EdgeTtsAudioSource needs the optional peer 'msedge-tts'. Install it with: npm install msedge-tts",
    )
  }
}

async function loadFfmpegPath(): Promise<string> {
  try {
    const mod: any = await import('ffmpeg-static')
    const path = mod.default ?? mod
    if (typeof path !== 'string') throw new Error('no path')
    return path
  } catch {
    throw new Error(
      'EdgeTtsAudioSource needs an ffmpeg binary. Install the optional peer with: npm install ffmpeg-static, ' +
        'or pass ffmpegPath pointing at your own build.',
    )
  }
}

/** Voices that are known to work well, as a starting point rather than a limit. */
export const SUGGESTED_VOICES = [
  { name: 'he-IL-AvriNeural', locale: 'he-IL', gender: 'Male' },
  { name: 'he-IL-HilaNeural', locale: 'he-IL', gender: 'Female' },
  { name: 'en-US-AriaNeural', locale: 'en-US', gender: 'Female' },
  { name: 'en-US-GuyNeural', locale: 'en-US', gender: 'Male' },
  { name: 'en-GB-SoniaNeural', locale: 'en-GB', gender: 'Female' },
  { name: 'ar-SA-HamedNeural', locale: 'ar-SA', gender: 'Male' },
  { name: 'ru-RU-SvetlanaNeural', locale: 'ru-RU', gender: 'Female' },
  { name: 'fr-FR-DeniseNeural', locale: 'fr-FR', gender: 'Female' },
] as const
