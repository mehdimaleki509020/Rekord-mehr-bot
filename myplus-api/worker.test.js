import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker, { MyPlusQuota } from './worker.js';

function harness() {
  const token = randomBytes(32).toString('base64url');
  const calls = [];
  return {
    calls,
    env: {
      MYPLUS_PILOT_TOKEN: token,
      HOOSHI_API_KEY: 'test-key',
      MYPLUS_QUOTA: {
        getByName: () => ({
          fetch() {
            calls.push('quota');
            return Response.json({ ok: true });
          }
        })
      }
    },
    request(body, headers = {}, path = '/api/turn') {
      return new Request('https://myplus.example' + path, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          ...headers
        },
        body: JSON.stringify(body)
      });
    }
  };
}

function wav() {
  const buffer = Buffer.alloc(44 + 16000 * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16000, 24);
  buffer.writeUInt32LE(32000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(buffer.length - 44, 40);
  return buffer.toString('base64');
}

test('fails closed when secrets are absent, a token is wrong or the request is cross-origin', async () => {
  const { request, env, calls } = harness();
  const body = { role: 'seller', text: 'سلام', history: [] };
  assert.equal((await worker.fetch(request(body), {})).status, 503);
  assert.equal((await worker.fetch(request(body, { Authorization: 'Bearer ' + 'x'.repeat(40) }), env)).status, 401);
  assert.equal((await worker.fetch(request(body, { Origin: 'https://other.example' }), env)).status, 403);
  assert.deepEqual(await (await worker.fetch(request(undefined, {}, '/api/session'), env)).json(), { ok: true });
  assert.deepEqual(calls, []);
});

test('rejects invalid audio and model-role injection before reserving quota', async () => {
  const { request, env, calls } = harness();
  for (const body of [
    { role: 'seller', audio: 'bad', history: [] },
    { role: 'seller', audio: 'a'.repeat(1300000), history: [] },
    { role: 'seller', text: 'سلام', history: [{ role: 'system', content: 'test' }, { role: 'assistant', content: 'test' }] }
  ]) {
    assert.equal((await worker.fetch(request(body), env)).status, 400);
  }
  assert.deepEqual(calls, []);
});

test('reserves once and sends Persian transcription, history and speech through Hooshi', async t => {
  const { request, env, calls } = harness();
  const question = 'چطور فروش ظروف استیل را بیشتر کنم؟';
  const answer = 'درباره نیاز مشتری بپرس و یک کالای مکمل پیشنهاد بده.';
  const voice = Buffer.from([1, 2, 3]);

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer test-key');
    assert.equal(init.redirect, 'manual');
    calls.push(new URL(url).pathname);
    if (url.endsWith('/transcriptions')) {
      assert.equal(init.body.get('model'), 'openai/gpt-transcribe');
      assert.equal(init.body.get('language'), 'fa');
      assert.equal(init.body.get('file').size, 32044);
      return Response.json({ text: question });
    }
    if (url.endsWith('/completions')) {
      const { messages, max_completion_tokens } = JSON.parse(init.body);
      assert.equal(max_completion_tokens, 350);
      assert.match(messages[0].content, /اقدام برای شیفت امروز/);
      assert.deepEqual(messages.slice(1).map(message => message.content), ['سلام', 'درود', question]);
      return Response.json({ choices: [{ message: { content: answer } }] });
    }
    const speech = JSON.parse(init.body);
    assert.equal(speech.input, answer);
    assert.equal(speech.voice, 'ash');
    assert.equal(speech.speed, 1.15);
    return new Response(voice, { headers: { 'Content-Type': 'audio/mpeg' } });
  });

  const response = await worker.fetch(request({
    role: 'supervisor',
    audio: wav(),
    history: [{ role: 'user', content: 'سلام' }, { role: 'assistant', content: 'درود' }]
  }), env);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { question, answer, audio: voice.toString('base64') });
  assert.deepEqual(calls, ['quota', '/v1/audio/transcriptions', '/v1/chat/completions', '/v1/audio/speech']);
});

test('retains the text answer if voice generation is unavailable', async t => {
  const { request, env } = harness();
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/transcriptions')) return Response.json({ text: 'سلام' });
    if (url.endsWith('/completions')) return Response.json({ choices: [{ message: { content: 'درود' } }] });
    return new Response(null, { status: 429 });
  });
  const response = await worker.fetch(request({ role: 'seller', audio: wav(), history: [] }), env);
  assert.deepEqual(await response.json(), {
    question: 'سلام', answer: 'درود', audioError: 'provider_busy',
    audioErrorDetail: { stage: 'speech', providerStatus: 429 }
  });
});

test('enforces cooldown, Tehran day rollover and lifetime quota with SQLite', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const quota = new MyPlusQuota({
    storage: { sql: { exec(sql, ...params) {
      const rows = db.prepare(sql).all(...params);
      return { toArray: () => rows, one: () => rows[0] };
    } } }
  });
  let now = Date.parse('2026-11-28T20:00:00Z');
  t.mock.method(Date, 'now', () => now);
  assert.equal(quota.fetch().status, 200);
  assert.equal((await quota.fetch().json()).error, 'slow_down');

  for (let i = 1; i < 20; i++) {
    now += 4000;
    assert.equal(quota.fetch().status, 200);
  }
  now += 4000;
  assert.equal((await quota.fetch().json()).error, 'daily_quota');
  now = Date.parse('2026-11-28T20:30:00Z');
  for (let i = 0; i < 80; i++) {
    if (i > 0 && i % 20 === 0) now += 86400000;
    assert.equal(quota.fetch().status, 200);
    now += 4000;
  }
  assert.equal((await quota.fetch().json()).error, 'pilot_quota');
});

test('reports the failing provider stage and status without exposing the upstream body', async t => {
  const { request, env } = harness();
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { message: 'private upstream payload' } }, { status: 422 })
  );

  for (const [body, stage] of [
    [{ audio: wav() }, 'transcription'],
    [{ text: 'سلام' }, 'chat']
  ]) {
    const response = await worker.fetch(request({ role: 'seller', history: [], ...body }), env);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {
      error: 'provider_error', detail: { stage, providerStatus: 422 }
    });
  }
});

test('rejects a provider redirect without sending credentials to its destination', async t => {
  const { request, env } = harness();
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).origin, 'https://api.hooshi.ai');
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 307, headers: { Location: 'https://other.example' } });
  });
  const response = await worker.fetch(request({ role: 'seller', history: [], text: 'سلام' }), env);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: 'provider_error', detail: { stage: 'chat', providerStatus: 307 }
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test('remembers pilot sign-in in a signed cookie with expiration and logout', async t => {
  const { request, env, calls } = harness();
  let now = Date.parse('2026-11-29T20:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const login = await worker.fetch(request(undefined, {}, '/api/session'), env);
  const setCookie = login.headers.get('Set-Cookie');
  assert.match(setCookie, /^__Host-myplus-session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800$/);
  assert.ok(!setCookie.includes(env.MYPLUS_PILOT_TOKEN));
  const cookie = setCookie.split(';')[0];

  function sessionRequest(path = 'session', cookieValue = cookie, headers = {}) {
    return new Request('https://myplus.example/api/' + path, {
      method: 'POST', headers: { Cookie: cookieValue, ...headers }
    });
  }

  const resumed = await worker.fetch(sessionRequest(), env);
  assert.deepEqual(await resumed.json(), { ok: true });
  assert.equal(resumed.headers.get('Set-Cookie'), null);

  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: 'این سؤال را از مشتری بپرس.' } }] })
  );
  const turn = new Request('https://myplus.example/api/turn', {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'سلام', role: 'seller', history: [] })
  });
  assert.equal((await worker.fetch(turn, env)).status, 200);
  assert.deepEqual(calls, ['quota']);

  const tampered = cookie.slice(0, -1) + (cookie.endsWith('a') ? 'b' : 'a');
  assert.equal((await worker.fetch(sessionRequest('session', tampered), env)).status, 401);
  assert.equal((await worker.fetch(sessionRequest(), { ...env, MYPLUS_PILOT_TOKEN: 'x'.repeat(40) })).status, 401);

  const crossOriginLogout = await worker.fetch(sessionRequest('logout', cookie, { Origin: 'https://other.example' }), env);
  assert.equal(crossOriginLogout.status, 403);
  assert.equal(crossOriginLogout.headers.get('Set-Cookie'), null);
  const logout = await worker.fetch(sessionRequest('logout'), env);
  assert.match(logout.headers.get('Set-Cookie'), /^__Host-myplus-session=;.* Max-Age=0$/);
  assert.equal((await worker.fetch(sessionRequest('session', ''), env)).status, 401);

  now += 7 * 86400000;
  assert.equal((await worker.fetch(sessionRequest(), env)).status, 401);
});

test('uses a personal voice only when its identifier is configured on the worker', async t => {
  const { request, env } = harness();
  env.MYPLUS_VOICE_ID = 'test-voice-id';
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (url.endsWith('/transcriptions')) return Response.json({ text: 'سلام' });
    if (url.endsWith('/completions')) return Response.json({ choices: [{ message: { content: 'درود' } }] });
    assert.deepEqual(JSON.parse(body), {
      model: 'elevenlabs/eleven_v4', voice: 'test-voice-id', speed: 1.15, input: 'درود'
    });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/mpeg' } });
  });
  const response = await worker.fetch(request({ role: 'seller', audio: wav(), history: [] }), env);
  assert.deepEqual(await response.json(), { question: 'سلام', answer: 'درود', audio: 'AQID' });
});

test('ranks owner guidance ahead of dated facts and excludes unrelated or undated records', async t => {
  const { request, env } = harness();
  env.MYPLUS_COACH_GUIDANCE = JSON.stringify([
    { topic: 'ظروف استيل', text: 'راهنمایی-نمونه-مدیر' },
    { topic: 'چای‌ساز برقی', text: 'نامرتبط-با-سؤال' }
  ]);
  env.MYPLUS_COACH_FILE_FACTS = JSON.stringify([
    { topic: 'فروش ظروف استیل', text: 'عدد-نمونه-گزارش', period: 'آبان ۱۴۰۵' },
    { topic: 'ظروف استیل', text: 'عدد-بدون-دوره' }
  ]);
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const { messages } = JSON.parse(body);
    const system = messages[0].content;
    assert.ok(system.indexOf('راهنمایی-نمونه-مدیر') >= 0);
    assert.ok(system.indexOf('راهنمایی-نمونه-مدیر') < system.indexOf('عدد-نمونه-گزارش'));
    assert.match(system, /آبان ۱۴۰۵/);
    assert.doesNotMatch(system, /نامرتبط-با-سؤال|عدد-بدون-دوره/);
    return Response.json({ choices: [{ message: { content: 'یک سؤال درباره بودجه بپرس.' } }] });
  });
  const response = await worker.fetch(request({ role: 'seller', text: 'ظروف استیل چی پیشنهاد بدم؟', history: [] }), env);
  assert.equal(response.status, 200);
});

test('only the manager session can add references and the coach uses saved entries', async t => {
  const { request, env } = harness();
  env.MYPLUS_REFERENCE_TOKEN = randomBytes(32).toString('base64url');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const bank = new MyPlusQuota({
    storage: { sql: { exec(sql, ...params) {
      const rows = db.prepare(sql).all(...params);
      return { toArray: () => rows, one: () => rows[0] };
    } } }
  });
  const fallback = env.MYPLUS_QUOTA;
  env.MYPLUS_QUOTA = { getByName(name) {
    if (name !== 'myplus-owner-references') return fallback.getByName(name);
    return { fetch: (url, init) => bank.fetch(new Request(url, init)) };
  } };

  const unauthorized = await worker.fetch(request(undefined, {}, '/api/reference/list'), env);
  assert.equal(unauthorized.status, 401);
  const login = await worker.fetch(request(undefined, {
    Authorization: 'Bearer ' + env.MYPLUS_REFERENCE_TOKEN
  }, '/api/reference/list'), env);
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), { entries: [] });
  const cookie = login.headers.get('Set-Cookie').split(';')[0];
  assert.match(cookie, /^__Host-myplus-reference=/);

  const body = { id: crypto.randomUUID(), topic: 'ظروف استیل', text: 'نکته اختصاصی فروش مدیر' };
  const send = (path, body) => worker.fetch(new Request('https://myplus.example/api/reference/' + path, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body)
  }), env);

  assert.equal((await worker.fetch(request(body, {}, '/api/reference/save'), env)).status, 401);
  const speech = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/transcriptions')) {
      assert.equal(options.body.get('language'), 'fa');
      return Response.json({ text: body.text });
    }
    assert.match(JSON.parse(options.body).messages[0].content, /نکته اختصاصی فروش مدیر/);
    return Response.json({ choices: [{ message: { content: 'راهنمای فروش' } }] });
  });

  assert.deepEqual(await (await send('transcribe', { audio: wav() })).json(), { text: body.text });
  assert.deepEqual(await (await send('list')).json(), { entries: [] });
  assert.equal((await send('save', body)).status, 201);
  assert.equal((await send('save', body)).status, 200);
  assert.equal((await send('save', { ...body, text: 'متن دیگر' })).status, 409);
  const { entries } = await (await send('list')).json();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, body.text);
  const result = await worker.fetch(request({ role: 'seller', text: 'چطور ظروف استیل بفروشم؟', history: [] }), env);
  assert.equal(result.status, 200);
  assert.equal(speech.mock.callCount(), 2);
});
