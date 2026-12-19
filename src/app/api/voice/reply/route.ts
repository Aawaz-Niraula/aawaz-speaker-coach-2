import Anthropic from '@anthropic-ai/sdk';
import { NextRequest } from 'next/server';

import { logProviderError } from '@/lib/ai';
import { readJsonObject } from '@/lib/body';
import { requireSameOrigin } from '@/lib/identity';
import { VOICE_MODEL, buildMessages, buildSystemPrompt, parseVoiceRequest } from '@/lib/voice';
import { passVoiceGate } from '@/lib/voice-gate';

/**
 * POST /api/voice/reply — the live coach's next line, streamed.
 *
 * Body: { mode: 'coach' | 'interview' | 'drill', drill?, topic?, history: [{ role, content, delivery? }] }
 *
 * Responds with newline-delimited JSON so the app can start speaking the first
 * sentence before the rest is written:
 *   {"type":"text","text":"Nice start."}
 *   {"type":"done","stopReason":"end_turn"}
 * or, if the reply fails part-way, {"type":"error","error":"…"}.
 */

const client = new Anthropic();

/** Each turn is spoken, so it stays short. */
const MAX_REPLY_TOKENS = 300;

export async function POST(req: NextRequest) {
  const originError = requireSameOrigin(req);
  if (originError) return originError;

  if (!process.env.ANTHROPIC_API_KEY) {
    return Response.json({ error: 'Server configuration error: missing API key.' }, { status: 500 });
  }

  const { body, response: bodyError } = await readJsonObject(req);
  if (bodyError) return bodyError;

  const parsed = parseVoiceRequest(body);
  if ('error' in parsed) return Response.json({ error: parsed.error }, { status: 400 });
  const { request } = parsed;

  const gate = await passVoiceGate(req, {
    action: 'voice-reply',
    perUser: { count: 40, windowMs: 60 * 1000 },
    global: { count: 600, windowMs: 60 * 1000 },
  });
  if (gate) return gate;

  const encoder = new TextEncoder();
  const line = (value: object) => encoder.encode(`${JSON.stringify(value)}\n`);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const reply = client.messages.stream(
          {
            model: VOICE_MODEL,
            max_tokens: MAX_REPLY_TOKENS,
            // A spoken turn needs speed, not deliberation.
            thinking: { type: 'disabled' },
            output_config: { effort: 'low' },
            // Caches the conversation so far; each turn only appends to it.
            cache_control: { type: 'ephemeral' },
            system: buildSystemPrompt(request),
            messages: buildMessages(request),
          },
          // Stop paying for tokens once the app hangs up (the user barged in).
          { signal: req.signal },
        );

        for await (const event of reply) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            controller.enqueue(line({ type: 'text', text: event.delta.text }));
          }
        }

        const message = await reply.finalMessage();
        if (message.stop_reason === 'refusal') {
          controller.enqueue(line({ type: 'error', error: "Let's talk about something else." }));
        } else {
          controller.enqueue(line({ type: 'done', stopReason: message.stop_reason }));
        }
      } catch (error) {
        if (req.signal.aborted) {
          // The app cancelled; nobody is listening.
        } else if (error instanceof Anthropic.APIError) {
          logProviderError('voice-reply', error.status ?? 0, error.message);
          const busy = error.status === 429 || (error.status ?? 0) >= 500;
          controller.enqueue(line({ type: 'error', error: busy ? 'The coach is busy. Say that again in a moment.' : 'The coach could not answer right now.' }));
        } else {
          console.error('[voice-reply] stream failed:', error);
          controller.enqueue(line({ type: 'error', error: 'The coach could not answer right now.' }));
        }
      } finally {
        try {
          controller.close();
        } catch {
          // Already closed by a cancelled request.
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      // Keeps proxies from buffering the stream.
      'X-Accel-Buffering': 'no',
    },
  });
}

export const runtime = 'nodejs';
export const maxDuration = 60;
