import { NextRequest } from 'next/server';

import { isAbortTimeout, logProviderError } from '@/lib/ai';
import { readJsonObject } from '@/lib/body';
import { fetchWithRetryLimited } from '@/lib/fetch';
import { requireSameOrigin } from '@/lib/identity';
import { INWORLD_MODEL, SPEAK_SAMPLE_RATE, parseSpeakRequest } from '@/lib/voice';
import { passVoiceGate } from '@/lib/voice-gate';

/**
 * POST /api/voice/speak — one sentence of the live coach's voice.
 *
 * Body: { text, voice?: 'coach' | 'interviewer', rate?: 0.8–1.25 }
 * Returns audio/wav (16-bit mono, 24 kHz) from Inworld TTS.
 *
 * The key stays here: Inworld wants it as `Authorization: Basic <key>`.
 */

const INWORLD_TTS_URL = 'https://api.inworld.ai/tts/v1/voice';

export async function POST(req: NextRequest) {
  const originError = requireSameOrigin(req);
  if (originError) return originError;

  const apiKey = process.env.INWORLD_API_KEY;
  if (!apiKey) {
    return Response.json({ error: 'Server configuration error: missing API key.' }, { status: 500 });
  }

  const { body, response: bodyError } = await readJsonObject(req);
  if (bodyError) return bodyError;

  const parsed = parseSpeakRequest(body);
  if ('error' in parsed) return Response.json({ error: parsed.error }, { status: 400 });

  const gate = await passVoiceGate(req, {
    action: 'voice-speak',
    perUser: { count: 90, windowMs: 60 * 1000 },
    global: { count: 1500, windowMs: 60 * 1000 },
  });
  if (gate) return gate;

  try {
    const res = await fetchWithRetryLimited('live-tts', INWORLD_TTS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: parsed.text,
        voiceId: parsed.voiceId,
        modelId: INWORLD_MODEL,
        audioConfig: {
          audioEncoding: 'WAV',
          sampleRateHertz: SPEAK_SAMPLE_RATE,
          speakingRate: parsed.rate,
        },
      }),
      // Cancelled when the app hangs up (the user barged in), or after 15 s.
      // Passed here, not as a timeout argument, which would replace it.
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(15000)]),
    }, 0, 0);

    const data = await res.json().catch(() => ({})) as { audioContent?: unknown; message?: unknown; error?: { message?: unknown } };
    if (!res.ok || typeof data.audioContent !== 'string' || !data.audioContent) {
      const message = typeof data.message === 'string' ? data.message : typeof data.error?.message === 'string' ? data.error.message : undefined;
      logProviderError('voice-speak', res.ok ? 502 : res.status, message);
      const busy = res.status === 429 || res.status >= 500;
      return Response.json({ error: 'The coach lost its voice for a moment.' }, { status: busy ? 503 : 502 });
    }

    const audio = Buffer.from(data.audioContent, 'base64');
    return new Response(audio, {
      headers: {
        'Content-Type': 'audio/wav',
        'Content-Length': String(audio.byteLength),
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    if (!isAbortTimeout(error)) console.error('[voice-speak] failed:', error);
    return Response.json({ error: 'The coach lost its voice for a moment.' }, { status: 503 });
  }
}

export const runtime = 'nodejs';
export const maxDuration = 30;
