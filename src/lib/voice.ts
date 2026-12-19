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
import { findPersona, personaVoice, type Persona } from '@/lib/voice-personas';

export const VOICE_MODEL = process.env.VOICE_CLAUDE_MODEL || 'claude-haiku-5-5';

export const VOICE_MODES = ['coach', 'interview', 'debate', 'drill'] as const;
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
  /** The interview's role, or the debate's motion. */
  topic: string;
  /** Who the speaker faces in an interview or debate. */
  persona: Persona | null;
  /** The speaker's side of a debate motion. */
  side: 'for' | 'against';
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
  // line is the coach's, so a cue from the app goes before it.
  if (history.length && history[0].role === 'assistant') {
    history.unshift({ role: 'user', content: OPENING_CUE, delivery: null });
  }

  const persona = mode === 'interview' || mode === 'debate' ? findPersona(body.persona, mode) : null;
  const side = body.side === 'against' ? 'against' : 'for';

  return { request: { mode, history: mergeRuns(history), drill, topic, persona, side } };
}

const OPENING_CUE = '[The session just started. Open it.]';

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
    messages.push({ role: 'user', content: OPENING_CUE });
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
      const persona = request.persona ?? findPersona(null, 'interview');
      return `${persona.character}

You are running a realistic mock interview for: ${topic}, inside Aawaz Speaker Coach, a speaking practice app. Stay fully in character as ${persona.name} the whole time.
- When the session just started, introduce yourself by name in one sentence and ask the first question.
- Ask one question at a time. Mix common questions (tell me about yourself, strengths, a challenge you handled) with ones specific to the role.
- Follow up once when an answer is vague, then move on.
- Stay in character. Don't coach during the interview; the app gives the report at the end. Only if delivery is a real problem (much too fast, very quiet) may you react the way your character would.
- After about six questions, thank them and say you're ready to give their score.

${SPOKEN_RULES}`;
    }

    case 'debate': {
      const motion = request.topic || 'This house believes social media does more harm than good';
      const persona = request.persona ?? findPersona(null, 'debate');
      const theirs = request.side === 'for' ? 'against' : 'for';
      return `${persona.character}

You are in a live one-on-one spoken debate inside Aawaz Speaker Coach, a speaking practice app. Stay fully in character as ${persona.name} the whole time.
The motion: "${motion}". The speaker argues ${request.side.toUpperCase()} the motion. You argue ${theirs.toUpperCase()} it, and you genuinely try to win.
- When the session just started, greet them by name, state the motion and your side in one or two sentences, and invite their opening argument.
- Each turn: respond to the specific point they just made first (quote or paraphrase it), then add one argument of your own, then hand back with a challenge or question.
- Keep turns short and punchy, like a real exchange, not speeches. Never agree to switch sides.
- After about six exchanges, ask for their closing statement. After it, give a two-sentence closing of your own and say the judges are ready.
- Don't coach or score during the debate; the app gives the report at the end.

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

const CATEGORY_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'One or two words.' },
    score: { type: 'integer', description: 'Out of 100.' },
    note: { type: 'string', description: 'At most 12 words.' },
  },
  required: ['name', 'score', 'note'],
  additionalProperties: false,
} as const;

const MOMENT_SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'integer', description: "Which of the speaker's turns, counting from 1." },
    quote: { type: 'string', description: "At most 14 words, copied from the speaker's turn." },
    kind: { type: 'string', enum: ['strong', 'weak'] },
    note: { type: 'string', description: 'Why it worked or what to say instead. At most 22 words.' },
  },
  required: ['answer', 'quote', 'kind', 'note'],
  additionalProperties: false,
} as const;

/** The JSON shape of the report after an interview or a debate. */
export function reportSchema(mode: VoiceMode) {
  const properties: Record<string, unknown> = {
    overall: { type: 'integer', description: 'Overall score out of 100.' },
    summary: { type: 'string', description: 'One or two spoken sentences: the verdict.' },
    categories: { type: 'array', items: CATEGORY_SCHEMA },
    strengths: { type: 'array', items: { type: 'string', description: 'At most 10 words.' } },
    fixes: { type: 'array', items: { type: 'string', description: 'At most 14 words.' } },
    moments: { type: 'array', items: MOMENT_SCHEMA },
  };
  const required = ['overall', 'summary', 'categories', 'strengths', 'fixes', 'moments'];
  if (mode === 'debate') {
    properties.winner = { type: 'string', enum: ['speaker', 'opponent', 'draw'] };
    properties.winnerReason = { type: 'string', description: 'One sentence: why they won or lost.' };
    required.push('winner', 'winnerReason');
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

export function buildScorePrompt(request: VoiceRequest): string {
  const shared = `The transcript comes from speech recognition. Lines in square brackets are the app's measurements of how the speaker spoke each turn; [Cut off] marks where the speaker talked over the other side.

Be honest and specific to what they actually said: a typical decent performance scores in the 60s and 70s. Give two or three strengths and three fixes, each short. Pick three to five key moments from the speaker's own turns, both strong and weak, quoting their words exactly. The summary is read aloud, so write it as one or two plain spoken sentences addressed to the speaker.`;

  if (request.mode === 'debate') {
    const motion = request.topic || 'the motion';
    const opponent = request.persona?.name ?? 'the opponent';
    return `You are Aawax, an expert debate judge. Judge this one-on-one spoken debate on "${motion}". The speaker argued ${request.side.toUpperCase()} the motion against ${opponent}.

Decide who won on the strength of arguments and rebuttals, not on who spoke more. Score five categories: Argument, Rebuttal, Evidence, Delivery, Composure.

${shared}`;
  }

  const topic = request.topic || 'a general job interview';
  const interviewer = request.persona?.name ?? 'the interviewer';
  return `You are Aawax, an interview coach. Score the candidate's mock interview for: ${topic}, run by ${interviewer}.

Score four categories: Content, Structure, Delivery, Confidence.

${shared}`;
}

/** The whole session as one transcript for scoring. */
export function buildScoreTranscript(request: VoiceRequest): string {
  const other = request.mode === 'debate'
    ? `Opponent (${request.persona?.name ?? 'opponent'})`
    : `Interviewer (${request.persona?.name ?? 'interviewer'})`;
  const speaker = request.mode === 'debate' ? 'Speaker' : 'Candidate';
  return request.history
    .filter((t) => t.content !== OPENING_CUE)
    .map((t) => `${t.role === 'assistant' ? other : speaker}: ${annotated(t)}`)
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

  const rate = clampNumber(body.rate, 0.8, 1.25) ?? 1;
  // A persona's own voice, when the app names one.
  const persona = typeof body.persona === 'string' ? personaVoice(body.persona) : undefined;
  if (persona) return { text, voiceId: persona, rate };
  const voice: SpeakVoice = body.voice === 'interviewer' ? 'interviewer' : 'coach';
  return { text, voiceId: SPEAK_VOICES[voice], rate };
}
