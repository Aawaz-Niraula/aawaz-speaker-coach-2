import Anthropic from '@anthropic-ai/sdk';
import { NextRequest } from 'next/server';

import { logProviderError } from '@/lib/ai';
import { readJsonObject } from '@/lib/body';
import { requireSameOrigin } from '@/lib/identity';
import { VOICE_MODEL, buildScorePrompt, buildScoreTranscript, parseVoiceRequest, reportSchema } from '@/lib/voice';
import { passVoiceGate } from '@/lib/voice-gate';

/**
 * POST /api/voice/score — the report at the end of a mock interview or debate.
 *
 * Body: the same shape as /api/voice/reply, with mode 'interview' or 'debate'.
 * Returns { overall, summary, categories: [{ name, score, note }], strengths,
 * fixes, moments: [{ answer, quote, kind, note }] }, plus { winner, winnerReason }
 * for a debate.
 */

const client = new Anthropic();

export async function POST(req: NextRequest) {
  const originError = requireSameOrigin(req);
  if (originError) return originError;

  if (!process.env.ANTHROPIC_API_KEY) {
    return Response.json({ error: 'Server configuration error: missing API key.' }, { status: 500 });
  }

  const { body, response: bodyError } = await readJsonObject(req);
  if (bodyError) return bodyError;

  const mode = body.mode === 'debate' ? 'debate' : 'interview';
  const parsed = parseVoiceRequest({ ...body, mode });
  if ('error' in parsed) return Response.json({ error: parsed.error }, { status: 400 });
  const { request } = parsed;

  if (!request.history.some((t) => t.role === 'user')) {
    return Response.json({ error: 'Answer at least one question first.' }, { status: 400 });
  }

  const gate = await passVoiceGate(req, {
    action: 'voice-score',
    perUser: { count: 6, windowMs: 60 * 1000 },
    global: { count: 120, windowMs: 60 * 1000 },
  });
  if (gate) return gate;

  try {
    const message = await client.messages.create(
      {
        model: VOICE_MODEL,
        max_tokens: 3000,
        output_config: {
          effort: 'medium',
          format: { type: 'json_schema', schema: reportSchema(request.mode) },
        },
        system: buildScorePrompt(request),
        messages: [{ role: 'user', content: buildScoreTranscript(request) }],
      },
      { signal: req.signal },
    );

    if (message.stop_reason === 'refusal') {
      return Response.json({ error: 'The coach could not score this session.' }, { status: 422 });
    }

    const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
    const score: unknown = JSON.parse(text);
    return Response.json(score);
  } catch (error) {
    if (error instanceof Anthropic.APIError) {
      logProviderError('voice-score', error.status ?? 0, error.message);
      const busy = error.status === 429 || (error.status ?? 0) >= 500;
      return Response.json({ error: 'The coach could not score this session right now.' }, { status: busy ? 503 : 502 });
    }
    console.error('[voice-score] failed:', error);
    return Response.json({ error: 'The coach could not score this session right now.' }, { status: 502 });
  }
}

export const runtime = 'nodejs';
export const maxDuration = 60;
