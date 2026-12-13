/**
 * Audio sources.
 *
 * The platform plays WAV files that it fetches from a URL you provide, and it
 * has no text-to-speech of its own. That leaves a gap between "the sentence I
 * want the caller to hear" and "a public URL to a WAV file", and every
 * integration ends up filling it.
 *
 * `AudioSource` is that gap, expressed as one small interface. The core library
 * deliberately does not pick a speech engine: a client library is the wrong
 * place to bind an application to one vendor. A working implementation using
 * Microsoft Edge voices ships separately under `@abaye123/vorbal-sdk/tts`.
 */

/** What you want the caller to hear. */
export type AudioSpec =
  /** A URL, or several played back to back. */
  | string
  | string[]
  /** A sentence to speak. */
  | SpeechSpec
  /** A mixed sequence, resolved in order into one playlist. */
  | AudioSpec[]

export interface SpeechSpec {
  text: string
  /** Engine-specific voice id. */
  voice?: string
  /** Engine-specific rate, for example `'1'`, `'0.75'` or `'slow'`. */
  rate?: string
  pitch?: string
  volume?: string
}

/**
 * Turns a spec into WAV URLs the platform can fetch.
 *
 * Whatever an implementation does internally, the URLs it returns must stay
 * reachable for as long as the call might play them: the gateway fetches each
 * one at the moment it is used, not in advance.
 */
export interface AudioSource {
  resolve(spec: AudioSpec): Promise<string[]>
}

/** True for a spec that needs speech synthesis rather than a plain URL. */
export function isSpeechSpec(spec: unknown): spec is SpeechSpec {
  return typeof spec === 'object' && spec !== null && typeof (spec as SpeechSpec).text === 'string'
}

/**
 * Accepts URLs only.
 *
 * The right choice when every prompt is a file you already host. Passing a
 * `SpeechSpec` throws rather than silently playing nothing, because a caller
 * hearing silence is far harder to diagnose than an error at the call site.
 */
export class UrlAudioSource implements AudioSource {
  async resolve(spec: AudioSpec): Promise<string[]> {
    return flatten(spec, (speech) => {
      throw new TypeError(
        `UrlAudioSource cannot speak text (${JSON.stringify(speech.text.slice(0, 40))}). ` +
          'Use a speech-capable source such as EdgeTtsAudioSource from @abaye123/vorbal-sdk/tts.',
      )
    })
  }
}

/**
 * Walks a spec into a flat list of URLs, delegating speech to a callback.
 *
 * Shared by every implementation so nesting and ordering behave identically
 * regardless of which engine is plugged in.
 */
export async function flatten(
  spec: AudioSpec,
  speak: (spec: SpeechSpec) => Promise<string> | string,
): Promise<string[]> {
  if (typeof spec === 'string') return [spec]
  if (isSpeechSpec(spec)) return [await speak(spec)]

  const out: string[] = []
  for (const item of spec) out.push(...(await flatten(item, speak)))
  return out
}
