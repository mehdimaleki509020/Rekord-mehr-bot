const HOOSHI = 'https://api.hooshi.ai/v1';
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{32,128}$/;
const AUDIO_BYTES = 44 + 30 * 16000 * 2;
const REQUEST_BYTES = Math.ceil(AUDIO_BYTES / 3) * 4 + 24000;
const DAILY_TURNS = 20;
const PILOT_TURNS = 100;
const COOLDOWN_MS = 4000;
const MAX_QUESTION = 700;
const MAX_ANSWER = 650;
const roles = {
  seller: 'فروشنده',
  supervisor: 'سوپروایزر',
  manager: 'مدیر کتگوری'
};

class ApiError extends Error {
  constructor(status, code, detail) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
}

function isoDayInTehran(now) {
  return new Date(now + 210 * 60000).toISOString().slice(0, 10);
}

export class MyPlusQuota {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS quota (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      day TEXT NOT NULL,
      daily INTEGER NOT NULL,
      total INTEGER NOT NULL,
      last_at INTEGER NOT NULL
    )`);
  }

  fetch() {
    // A single synchronous write makes the reservation atomic across requests.
    const now = Date.now();
    const day = isoDayInTehran(now);
    const reserved = this.sql.exec(`
      INSERT INTO quota (id, day, daily, total, last_at) VALUES (1, ?, 1, 1, ?)
      ON CONFLICT(id) DO UPDATE SET
        daily = CASE WHEN day = excluded.day THEN daily + 1 ELSE 1 END,
        day = excluded.day, total = total + 1, last_at = excluded.last_at
      WHERE total < ? AND (day <> excluded.day OR daily < ?) AND last_at <= ?
      RETURNING total
    `, day, now, PILOT_TURNS, DAILY_TURNS, now - COOLDOWN_MS).toArray();
    if (reserved.length) return json({ ok: true });
    const usage = this.sql.exec('SELECT day, daily, total FROM quota WHERE id = 1').one();
    if (usage.total >= PILOT_TURNS) return json({ error: 'pilot_quota' }, 429);
    if (usage.day === day && usage.daily >= DAILY_TURNS) {
      return json({ error: 'daily_quota' }, 429);
    }
    return json({ error: 'slow_down' }, 429);
  }
}

async function authorized(request, expected) {
  const supplied = request.headers.get('Authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!TOKEN_FORMAT.test(supplied ?? '')) return false;
  const encoder = new TextEncoder();
  const [actualHash, expectedHash] = await Promise.all(
    [supplied, expected].map(token => crypto.subtle.digest('SHA-256', encoder.encode(token)))
  );
  // Workers provides a timing-safe comparison. The fallback is for Node-based tests.
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(actualHash, expectedHash);
  const actual = new Uint8Array(actualHash);
  const target = new Uint8Array(expectedHash);
  return actual.reduce((diff, byte, i) => diff | (byte ^ target[i]), 0) === 0;
}

async function readBytes(body, maximum, error) {
  const reader = body?.getReader();
  if (!reader) throw error;
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximum) {
        await reader.cancel();
        throw error;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function parseAudio(encoded) {
  if (typeof encoded !== 'string' || encoded.length > Math.ceil(AUDIO_BYTES / 3) * 4) {
    throw new ApiError(400, 'invalid_audio');
  }
  let bytes;
  try {
    bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  } catch {
    throw new ApiError(400, 'invalid_audio');
  }
  if (bytes.length <= 44 || bytes.length > AUDIO_BYTES || bytes.length % 2) {
    throw new ApiError(400, 'invalid_audio');
  }
  // Require canonical 16 kHz mono PCM WAV so the byte limit also bounds billable duration.
  const wav = new DataView(bytes.buffer);
  if (wav.getUint32(0) !== 0x52494646 || wav.getUint32(4, true) !== bytes.length - 8 ||
      wav.getUint32(8) !== 0x57415645 || wav.getUint32(12) !== 0x666d7420 ||
      wav.getUint32(16, true) !== 16 || wav.getUint16(20, true) !== 1 ||
      wav.getUint16(22, true) !== 1 || wav.getUint32(24, true) !== 16000 ||
      wav.getUint32(28, true) !== 32000 || wav.getUint16(32, true) !== 2 ||
      wav.getUint16(34, true) !== 16 || wav.getUint32(36) !== 0x64617461 ||
      wav.getUint32(40, true) !== bytes.length - 44) {
    throw new ApiError(400, 'invalid_audio');
  }
  return bytes;
}

function parseTurn(data) {
  if (!data || !Object.hasOwn(roles, data.role) || !Array.isArray(data.history) ||
      data.history.length > 4 || data.history.length % 2) {
    throw new ApiError(400, 'invalid_question');
  }
  const history = data.history.map((message, index) => {
    const role = index % 2 ? 'assistant' : 'user';
    if (message?.role !== role || typeof message.content !== 'string' ||
        !message.content.trim() || message.content.length > MAX_QUESTION) {
      throw new ApiError(400, 'invalid_question');
    }
    return { role, content: message.content.trim() };
  });

  if (Object.hasOwn(data, 'audio') && !Object.hasOwn(data, 'text')) {
    return { role: data.role, history, audio: parseAudio(data.audio) };
  }
  if (Object.hasOwn(data, 'audio') || typeof data.text !== 'string' ||
      !data.text.trim() || data.text.length > MAX_QUESTION) {
    throw new ApiError(400, 'invalid_question');
  }
  return { role: data.role, history, text: data.text.trim() };
}

const providerStages = {
  '/audio/transcriptions': 'transcription',
  '/chat/completions': 'chat',
  '/audio/speech': 'speech'
};

async function hooshi(path, payload, env, signal, read) {
  const headers = { Authorization: 'Bearer ' + env.HOOSHI_API_KEY };
  if (!(payload instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(payload);
  }

  const stage = providerStages[path];
  const deadline = AbortSignal.timeout(18000);
  let providerStatus;
  try {
    const response = await fetch(HOOSHI + path, {
      method: 'POST',
      headers,
      body: payload,
      // Workers supports manual redirects. The non-2xx check below rejects them.
      redirect: 'manual',
      signal: AbortSignal.any([signal, deadline])
    });
    providerStatus = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      const detail = { stage, providerStatus };
      if (providerStatus === 429) throw new ApiError(503, 'provider_busy', detail);
      if ([401, 402, 403].includes(providerStatus)) {
        throw new ApiError(503, 'provider_access', detail);
      }
      if (providerStatus === 504) throw new ApiError(504, 'provider_timeout', detail);
      throw new ApiError(502, 'provider_error', detail);
    }
    return await read(response);
  } catch (error) {
    if (error instanceof ApiError && error.detail) throw error;
    const timeout = deadline.aborted || error?.name === 'TimeoutError';
    const detail = { stage, providerStatus };
    throw new ApiError(timeout ? 504 : 502, timeout ? 'provider_timeout' : 'provider_error', detail);
  }
}

async function readProviderJson(response) {
  const bytes = await readBytes(response.body, 64000, new ApiError(502, 'provider_error'));
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function coach(turn, env, signal) {
  let question = turn.text;
  if (turn.audio) {
    const form = new FormData();
    form.set('file', new Blob([turn.audio], { type: 'audio/wav' }), 'myplus.wav');
    form.set('model', 'openai/gpt-transcribe');
    form.set('language', 'fa');
    const result = await hooshi('/audio/transcriptions', form, env, signal, readProviderJson);
    question = typeof result?.text === 'string' ? result.text.trim().slice(0, MAX_QUESTION) : '';
    if (!question) throw new ApiError(422, 'empty_audio');
  }

  const system = `مربی مای‌پلاس برای فروش ظروف و لوازم غیربرقی خانه هستی. نقش نمایشی کاربر: ${roles[turn.role]}.
به فارسی روان و محاوره‌ای محترمانه، در حداکثر سه جمله کوتاه و قابل خواندن پاسخ بده.
یک پیشنهاد عملی و متناسب با نقش ارائه بده. بدون جدول، نشانه‌گذاری مارک‌داون یا ایموجی.
به فروش واقعی، پرونده همکاران و اطلاعات داخلی دسترسی نداری؛ رقم یا سیاست داخلی نساز.`;
  const result = await hooshi('/chat/completions', {
    model: 'openai/gpt-5.4-mini',
    max_completion_tokens: 350,
    messages: [
      { role: 'system', content: system },
      ...turn.history,
      { role: 'user', content: question }
    ]
  }, env, signal, readProviderJson);
  const answer = result?.choices?.[0]?.message?.content;
  if (typeof answer !== 'string' || !answer.trim()) {
    throw new ApiError(502, 'provider_error', { stage: 'chat', providerStatus: 200 });
  }

  const reply = { question, answer: answer.trim().slice(0, MAX_ANSWER) };
  if (turn.audio) {
    try {
      const audio = await hooshi('/audio/speech', {
        model: 'openai/gpt-4o-mini-tts',
        voice: 'coral',
        input: reply.answer,
        instructions: 'به فارسی معیار ایران، طبیعی، صمیمی و با سرعت متوسط بخوان.'
      }, env, signal, response => {
        if (!response.headers.get('Content-Type')?.startsWith('audio/mpeg')) {
          throw new ApiError(502, 'provider_error');
        }
        return readBytes(response.body, 750000, new ApiError(502, 'provider_error'));
      });
      if (!audio.length) {
        throw new ApiError(502, 'provider_error', { stage: 'speech', providerStatus: 200 });
      }
      let binary = '';
      for (let offset = 0; offset < audio.length; offset += 8192) {
        binary += String.fromCharCode(...audio.subarray(offset, offset + 8192));
      }
      reply.audio = btoa(binary);
    } catch (error) {
      reply.audioError = error instanceof ApiError ? error.code : 'provider_error';
      reply.audioErrorDetail = error instanceof ApiError ? error.detail : undefined;
    }
  }
  return reply;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (!['/api/session', '/api/turn'].includes(url.pathname)) {
      return json({ error: 'not_found' }, 404);
    }
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return json({ error: 'forbidden' }, 403);
    if (!TOKEN_FORMAT.test(env.MYPLUS_PILOT_TOKEN ?? '') || !env.HOOSHI_API_KEY?.trim() ||
        !env.MYPLUS_QUOTA) {
      return json({ error: 'pilot_unavailable' }, 503);
    }
    try {
      if (!await authorized(request, env.MYPLUS_PILOT_TOKEN)) {
        return json({ error: 'unauthorized' }, 401);
      }
      if (url.pathname === '/api/session') return json({ ok: true });
      if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
        return json({ error: 'invalid_question' }, 415);
      }
      if (Number(request.headers.get('Content-Length')) > REQUEST_BYTES) {
        return json({ error: 'too_large' }, 413);
      }

      const bytes = await readBytes(request.body, REQUEST_BYTES, new ApiError(413, 'too_large'));
      let data;
      try {
        data = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new ApiError(400, 'invalid_question');
      }
      const turn = parseTurn(data);
      const quota = env.MYPLUS_QUOTA.getByName('myplus-pilot');
      const reservation = await quota.fetch('https://quota.internal/reserve', { method: 'POST' });
      if (reservation.status === 429) return reservation;
      if (!reservation.ok) throw new ApiError(503, 'pilot_unavailable');
      return json(await coach(turn, env, request.signal));
    } catch (error) {
      if (error instanceof ApiError) {
        return json({ error: error.code, detail: error.detail }, error.status);
      }
      return json({ error: 'pilot_unavailable' }, 503);
    }
  }
};
