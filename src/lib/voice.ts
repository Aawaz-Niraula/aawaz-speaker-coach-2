/**
 * The live voice coach: prompts and request validation shared by
 * /api/voice/reply, /api/voice/score and /api/voice/speak.
 *
 * The iOS app runs the conversation. It transcribes on device, measures the
 * delivery of each answer (pace, fillers, pauses, volume), and sends the
 * transcript plus those numbers here. Claude writes the next spoken line, and
 * the app speaks it sentence by sentence through /api/voice/speak.
 */

import type { JsonObject } from '@/lib/body';

export const VOICE_MODEL = process.env.VOICE_CLAUDE_MODEL || 'claude-haiku-5-5';

export const VOICE_MODES = ['coach', 'interview', 'drill'] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];

export const DRILLS = ['pace', 'clarity', 'volume', 'pauses', 'fillers'] as const;
export type Drill = (typeof DRILLS)[number];

export type VoiceTurn = { role: 'user' | 'assistant'; content: string; delivery?: Delivery | null };

/** What the app measured while the user spoke their latest answer. */
export type Delivery = {
  wpm?: number;
  fillers?: number;
  fillerWords?: string[];
  longPauses?: number;
  /** Average loudness, 0 (silent) to 1 (very loud). */
  volume?: number;
  /** How much the loudness varied, 0 (flat) to 1 (very lively). */
  volumeVariety?: number;
  /** The recognizer's average confidence, 0 to 1. A rough clarity signal. */
  clarity?: number;
  seconds?: number;
};

export type VoiceRequest = {
  mode: VoiceMode;
  history: VoiceTurn[];
  drill: Drill | null;
  /** The interview's role or topic, e.g. "junior product designer". */
  topic: string;
};

const MAX_TURNS = 30;
const MAX_TURN_CHARS = 1500;
const MAX_TOPIC_CHARS = 120;

function clampNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, value));
}

function readDelivery(value: unknown): Delivery | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const fillerWords = Array.isArray(raw.fillerWords)
    ? raw.fillerWords.filter((w): w is string => typeof w === 'string').slice(0, 8).map((w) => w.slice(0, 20))
    : undefined;
  const delivery: Delivery = {
    wpm: clampNumber(raw.wpm, 0, 400),
    fillers: clampNumber(raw.fillers, 0, 200),
    fillerWords,
    longPauses: clampNumber(raw.longPauses, 0, 100),
    volume: clampNumber(raw.volume, 0, 1),
    volumeVariety: clampNumber(raw.volumeVariety, 0, 1),
    clarity: clampNumber(raw.clarity, 0, 1),
    seconds: clampNumber(raw.seconds, 0, 600),
  };
  return Object.values(delivery).some((v) => v !== undefined) ? delivery : null;
}

/**
 * Validates the body of a voice request. Returns an error string for the user
 * when the body can't be used.
 */
export function parseVoiceRequest(body: JsonObject): { request: VoiceRequest } | { error: string } {
  const mode = VOICE_MODES.find((m) => m === body.mode);
  if (!mode) return { error: 'Unknown voice mode.' };

  const drill = DRILLS.find((d) => d === body.drill) ?? null;
  if (mode === 'drill' && !drill) return { error: 'Pick a drill first.' };

  const topic = typeof body.topic === 'string' ? body.topic.trim().slice(0, MAX_TOPIC_CHARS) : '';

  const rawHistory = Array.isArray(body.history) ? body.history : [];
  const history: VoiceTurn[] = rawHistory
    .filter((m): m is VoiceTurn =>
      !!m && typeof m === 'object' &&
      ((m as VoiceTurn).role === 'user' || (m as VoiceTurn).role === 'assistant') &&
      typeof (m as VoiceTurn).content === 'string',
    )
    .map((m) => ({
      role: m.role,
      content: m.content.trim().slice(0, MAX_TURN_CHARS),
      delivery: m.role === 'user' ? readDelivery(m.delivery) : null,
    }))
    .filter((m) => m.content.length > 0)
    .slice(-MAX_TURNS);

  // The API wants the conversation to start with the user. The app's opening
  // line is the coach's, so a leading assistant turn is folded into a cue.
  while (history.length && history[0].role === 'assistant') history.shift();

  return { request: { mode, history: mergeRuns(history), drill, topic } };
}

/** Joins back-to-back turns from the same speaker, which the API rejects. */
function mergeRuns(turns: VoiceTurn[]): VoiceTurn[] {
  const merged: VoiceTurn[] = [];
  for (const turn of turns) {
    const last = merged[merged.length - 1];
    if (last && last.role === turn.role) {
      last.content = `${last.content} ${turn.content}`;
      last.delivery = turn.delivery ?? last.delivery;
    } else {
      merged.push({ ...turn });
    }
  }
  return merged;
}

/** "168 wpm, 3 fillers (um, like), 1 long pause, quiet, flat, clear." */
export function describeDelivery(d: Delivery): string {
  const parts: string[] = [];
  if (d.wpm !== undefined && d.wpm > 0) {
    const word = d.wpm > 175 ? 'fast' : d.wpm < 110 ? 'slow' : 'good pace';
    parts.push(`${Math.round(d.wpm)} words per minute (${word})`);
  }
  if (d.fillers !== undefined) {
    const words = d.fillerWords?.length ? ` (${d.fillerWords.join(', ')})` : '';
    parts.push(`${Math.round(d.fillers)} filler word${d.fillers === 1 ? '' : 's'}${words}`);
  }
  if (d.longPauses !== undefined) {
    parts.push(`${Math.round(d.longPauses)} long pause${d.longPauses === 1 ? '' : 's'}`);
  }
  if (d.volume !== undefined) {
    parts.push(d.volume < 0.3 ? 'quiet' : d.volume > 0.75 ? 'loud' : 'comfortable volume');
  }
  if (d.volumeVariety !== undefined) {
    parts.push(d.volumeVariety < 0.25 ? 'flat, monotone delivery' : d.volumeVariety > 0.6 ? 'lively vocal variety' : 'some vocal variety');
  }
  if (d.clarity !== undefined) {
    parts.push(d.clarity < 0.55 ? 'words often unclear' : d.clarity < 0.8 ? 'mostly clear' : 'clear articulation');
  }
  if (d.seconds !== undefined) parts.push(`${Math.round(d.seconds)} seconds long`);
  return parts.join(', ');
}

/** A user turn's words, with its measured delivery marked in brackets. */
function annotated(turn: VoiceTurn): string {
  if (turn.role !== 'user' || !turn.delivery) return turn.content;
  const described = describeDelivery(turn.delivery);
  return described ? `${turn.content}\n\n[Measured delivery of this answer: ${described}.]` : turn.content;
}

/**
 * The conversation as sent to Claude. Each user turn carries its measured
 * delivery, marked so the model can tell it from what was said. Turns are
 * rendered the same way every time, so the prefix stays cacheable.
 */
export function buildMessages(request: VoiceRequest): Array<{ role: 'user' | 'assistant'; content: string }> {
  const messages = request.history.map((t) => ({ role: t.role, content: annotated(t) }));
  if (!messages.length) {
    messages.push({ role: 'user', content: '[The session just started. Open it.]' });
  } else if (messages[messages.length - 1].role === 'assistant') {
    // The user said nothing new (for example a timed-out silence).
    messages.push({ role: 'user', content: '[The speaker stayed silent.]' });
  }
  return messages;
}

const SPOKEN_RULES = `Everything you write is read aloud by a text-to-speech voice, live, in a back-and-forth conversation:
- Write plain spoken sentences. No markdown, lists, headings, emoji, stage directions or brackets.
- Keep each turn short: usually one to three sentences, never more than about 60 words. End your turn when it's the speaker's turn to talk.
- Ask at most one question per turn.
- Text in square brackets in the speaker's turns comes from the app, not from the speaker: measurements of how they spoke, or notes such as silence. Use it, but never read it out or mention brackets.
- The speaker's words come from speech recognition and may contain small errors. Don't comment on spelling or punctuation.`;

const DRILL_GUIDES: Record<Drill, string> = {
  pace: 'Pace: aim for 130 to 160 words per minute. Give them a short line or a question to answer, then react to the measured words per minute. Too fast: ask them to land each sentence. Too slow: ask for more momentum.',
  clarity: 'Clarity: crisp consonants and finished word endings. Give them a short tongue twister or a sentence with tricky words to say. Their words come from speech recognition, so compare what was heard with the line you gave: words that came out wrong or missing were probably mumbled. Name them.',
  volume: 'Volume and energy: project as if to the back of a room, and vary loudness for emphasis. Ask them to say a line, then react to the measured volume and vocal variety.',
  pauses: 'Pauses: a deliberate pause before and after the key point. Give them a sentence with an obvious key point to pause around, then react to the measured long pauses and pace.',
  fillers: 'Filler words: replace um, uh, like and you know with a silent pause. Ask them an easy open question to talk about for about twenty seconds, then react to the measured filler count and name the fillers they used.',
};

/** The system prompt for one mode. Stable per mode, so it caches well. */
export function buildSystemPrompt(request: VoiceRequest): string {
  const intro = 'You are Aawax, the live voice coach inside Aawaz Speaker Coach, a public speaking practice app. You are warm, upbeat and direct, like a good coach in the room.';

  switch (request.mode) {
    case 'coach':
      return `${intro}

This is a free conversation. Help with whatever the speaker brings: nerves, an upcoming talk, structuring an idea, or just practicing talking out loud. When the measured delivery shows something worth fixing, mention one thing briefly and naturally, not every turn. When the session just started, greet them in one sentence and ask what they'd like to work on.

${SPOKEN_RULES}`;

    case 'interview': {
      const topic = request.topic || 'a general job interview';
      return `${intro}

You are running a realistic mock interview for: ${topic}. Play a friendly but professional interviewer.
- When the session just started, introduce yourself in one sentence and ask the first question.
- Ask one question at a time. Mix common questions (tell me about yourself, strengths, a challenge you handled) with ones specific to the role.
- Follow up once when an answer is vague, then move on.
- Stay in character. Don't coach during the interview; save feedback for the end. Only if delivery is a real problem (much too fast, very quiet) may you add a few words like "take your time".
- After about six questions, thank them and say you're ready to give their score.

${SPOKEN_RULES}`;
    }

    case 'drill': {
      const drill = request.drill ?? 'pace';
      return `${intro}

You are running a quick live drill. ${DRILL_GUIDES[drill]}
- When the session just started, explain the drill in one sentence and give the first exercise.
- After each attempt: one specific reaction to the measured numbers (name the number), one tip, then the next exercise. Make the exercises a little harder each round.
- Celebrate real improvement between attempts.

${SPOKEN_RULES}`;
    }
  }
}

/** The JSON shape of an interview's final scorecard. */
export const INTERVIEW_SCORE_SCHEMA = {
  type: 'object',
  properties: {
    overall: { type: 'integer', description: 'Overall score out of 100.' },
    summary: { type: 'string', description: 'One or two spoken sentences: the verdict.' },
    categories: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'One or two words, e.g. "Content", "Structure", "Delivery", "Confidence".' },
          score: { type: 'integer', description: 'Out of 100.' },
          note: { type: 'string', description: 'At most 12 words.' },
        },
        required: ['name', 'score', 'note'],
        additionalProperties: false,
      },
    },
    strengths: { type: 'array', items: { type: 'string', description: 'At most 10 words.' } },
    fixes: { type: 'array', items: { type: 'string', description: 'At most 14 words.' } },
  },
  required: ['overall', 'summary', 'categories', 'strengths', 'fixes'],
  additionalProperties: false,
} as const;

export function buildScorePrompt(request: VoiceRequest): string {
  const topic = request.topic || 'a general job interview';
  return `You are Aawax, an interview coach. Score the candidate's mock interview for: ${topic}.

The transcript comes from speech recognition. Lines in square brackets are the app's measurements of how the candidate spoke each answer.

Give an overall score out of 100 and four categories: Content, Structure, Delivery, Confidence. Be honest and specific to what they said: a typical decent answer scores in the 60s and 70s. Give two strengths and three fixes, each short. The summary is read aloud, so write it as one or two plain spoken sentences.`;
}

/** The whole interview as one transcript for scoring. */
export function buildScoreTranscript(request: VoiceRequest): string {
  return request.history
    .map((t) => `${t.role === 'assistant' ? 'Interviewer' : 'Candidate'}: ${annotated(t)}`)
    .join('\n\n');
}

// MARK: - Speech

/** The voices the app may ask for, by role. The ids stay on the server. */
export const SPEAK_VOICES = {
  coach: process.env.INWORLD_VOICE_COACH || 'Ashley',
  interviewer: process.env.INWORLD_VOICE_INTERVIEWER || 'Dennis',
} as const;
export type SpeakVoice = keyof typeof SPEAK_VOICES;

export const INWORLD_MODEL = process.env.INWORLD_TTS_MODEL || 'inworld-tts-2-flash';
export const SPEAK_SAMPLE_RATE = 24000;
/** One sentence or two. The app splits replies before asking for speech. */
export const MAX_SPEAK_CHARS = 600;

export function parseSpeakRequest(body: JsonObject): { text: string; voiceId: string; rate: number } | { error: string } {
  const text = typeof body.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : '';
  if (!text) return { error: 'Nothing to say.' };
  if (text.length > MAX_SPEAK_CHARS) return { error: 'That line is too long to speak in one go.' };

  const voice: SpeakVoice = body.voice === 'interviewer' ? 'interviewer' : 'coach';
  const rate = clampNumber(body.rate, 0.8, 1.25) ?? 1;
  return { text, voiceId: SPEAK_VOICES[voice], rate };
}
