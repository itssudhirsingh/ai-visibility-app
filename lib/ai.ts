// lib/ai.ts — shared helper for all NotionCue tool API routes.
//
// Provider waterfall: NVIDIA → Groq → OpenAI.  Each route gets:
//
//   1. Automatic failover across up to three providers.
//   2. A per-provider timeout (default 25 s).
//   3. One automatic retry per provider if the model returns malformed
//      JSON (truncation, stray markdown fences, trailing commas).
//   4. A lightweight JSON repair pass before giving up.
//   5. Consistent, user-readable error messages.

// ── Provider configuration ────────────────────────────────────────────────────

interface Provider {
  name: string
  endpoint: string
  key: string
  model: string
}

function getProviders(): Provider[] {
  const providers: Provider[] = []

  if (process.env.NVIDIA_API_KEY) {
    providers.push({
      name: 'NVIDIA',
      endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
      key: process.env.NVIDIA_API_KEY,
      model: 'openai/gpt-oss-20b',
    })
  }

  if (process.env.GROQ_API_KEY) {
    providers.push({
      name: 'Groq',
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      key: process.env.GROQ_API_KEY,
      model: 'llama-3.3-70b-versatile',
    })
  }

  if (process.env.OPENAI_API_KEY) {
    providers.push({
      name: 'OpenAI',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      key: process.env.OPENAI_API_KEY,
      model: 'gpt-4o-mini',
    })
  }

  return providers
}

// ── Public types ──────────────────────────────────────────────────────────────

export class AICallError extends Error {
  status: number
  constructor(message: string, status = 500) {
    super(message)
    this.status = status
  }
}

export interface CallOpts {
  system: string
  user: string
  temperature?: number
  maxTokens?: number
  /** Per-provider timeout, ms. Default 25 s. */
  timeoutMs?: number
}

// ── JSON helpers ──────────────────────────────────────────────────────────────

/** Strip markdown fences and extract the first {...} or [...] block. */
function extractJsonBlock(raw: string): string {
  const cleaned = raw
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim()

  const objStart = cleaned.indexOf('{')
  const arrStart = cleaned.indexOf('[')
  const start =
    objStart === -1 ? arrStart
    : arrStart === -1 ? objStart
    : Math.min(objStart, arrStart)

  if (start === -1) return cleaned

  const isArray = cleaned[start] === '['
  const end = isArray ? cleaned.lastIndexOf(']') : cleaned.lastIndexOf('}')
  if (end === -1 || end <= start) return cleaned.slice(start)
  return cleaned.slice(start, end + 1)
}

/**
 * Best-effort repair for the handful of malformations LLMs
 * occasionally produce under load: trailing commas before a closing
 * bracket, and an unterminated string at the very end (from truncation).
 */
function attemptJsonRepair(block: string): string {
  let s = block
  s = s.replace(/,(\s*[}\]])/g, '$1')
  const lastLine = s.split('\n').pop() ?? ''
  const quoteCount = (lastLine.match(/(?<!\\)"/g) || []).length
  if (quoteCount % 2 === 1) {
    s += '"'
  }
  return s
}

/** Try JSON.parse, then a repaired version, then give up. */
function parseJsonLoose(raw: string): unknown | null {
  const block = extractJsonBlock(raw)
  try {
    return JSON.parse(block)
  } catch {
    try {
      return JSON.parse(attemptJsonRepair(block))
    } catch {
      return null
    }
  }
}

// ── Single provider call ──────────────────────────────────────────────────────

async function singleCall(
  provider: Provider,
  opts: CallOpts,
): Promise<string> {
  const {
    system, user,
    temperature = 1, maxTokens = 4096,
    timeoutMs = 25000,
  } = opts

  let response: Response
  try {
    response = await fetch(provider.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.key}`,
      },
      body: JSON.stringify({
        model: provider.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature,
        max_tokens: maxTokens,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new AICallError(`${provider.name} timed out`, 504)
    }
    throw new AICallError(`Could not reach ${provider.name}`, 502)
  }

  const rawText = await response.text()

  if (!response.ok) {
    if (response.status === 401) throw new AICallError(`${provider.name} auth failed`, 500)
    if (response.status === 429) throw new AICallError(`${provider.name} rate limited`, 429)
    throw new AICallError(`${provider.name} error (${response.status})`, 502)
  }

  let json: { choices?: { message?: { content?: string } }[] }
  try {
    json = JSON.parse(rawText)
  } catch {
    throw new AICallError(`${provider.name} returned unreadable response`, 502)
  }

  const text = json.choices?.[0]?.message?.content
  if (!text) {
    throw new AICallError(`${provider.name} returned empty response`, 502)
  }
  return text
}

// ── Waterfall caller ──────────────────────────────────────────────────────────

/**
 * Call the model via the provider waterfall (NVIDIA → Groq → OpenAI) and
 * parse its reply as JSON.  Each provider gets one retry on malformed JSON
 * before the waterfall moves on.
 *
 * Throws AICallError with a clean, user-safe message on final failure.
 */
export async function callAIForJson<T = unknown>(opts: CallOpts): Promise<T> {
  const providers = getProviders()

  if (providers.length === 0) {
    throw new AICallError(
      'No AI API key configured. Add NVIDIA_API_KEY, GROQ_API_KEY or OPENAI_API_KEY to environment variables.',
      500,
    )
  }

  let lastError = ''

  for (const provider of providers) {
    // Each provider gets up to 2 attempts (retry once on bad JSON)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const text = await singleCall(provider, opts)
        const parsed = parseJsonLoose(text)
        if (parsed !== null) {
          if (providers.indexOf(provider) > 0) {
            console.log(`[ai] success via ${provider.name} (fallback)`)
          }
          return parsed as T
        }
        lastError = `${provider.name} returned unparseable JSON`
        // Retry once on the same provider before moving on
      } catch (err) {
        lastError = err instanceof AICallError ? err.message : String(err)
        console.warn(`[ai] ${provider.name} attempt ${attempt + 1} failed:`, lastError)
        break // move to next provider on network/auth errors
      }
    }
  }

  throw new AICallError(
    'All AI providers failed. Please try again — this usually works on a second attempt.',
    502,
  )
}

// ── Error response helper ─────────────────────────────────────────────────────

/** Turn any caught error into a Response.json the same way every route should. */
export function aiErrorResponse(err: unknown) {
  if (err instanceof AICallError) {
    return Response.json({ error: err.message }, { status: err.status })
  }
  console.error('Unexpected route error:', err)
  return Response.json({ error: 'Something went wrong. Please try again.' }, { status: 500 })
}
