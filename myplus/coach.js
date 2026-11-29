const RECORD_MS = 30000;
const SAMPLE_RATE = 16000;

const errors = {
  unauthorized: 'کد ورود معتبر نیست. دوباره وارد شوید.',
  pilot_unavailable: 'سرویس مربی هنوز آماده نیست. ضبط و پخش محلی در دسترس است.',
  invalid_question: 'سؤال را کوتاه‌تر بنویسید و دوباره بفرستید.',
  invalid_audio: 'صدا قابل پردازش نبود. دوباره ضبط کنید.',
  empty_audio: 'گفتار واضحی تشخیص داده نشد. نزدیک میکروفون دوباره صحبت کنید.',
  too_large: 'حجم ضبط زیاد است. یک سؤال کوتاه‌تر ضبط کنید.',
  pilot_quota: 'سهمیه کل دوره آزمایشی تکمیل شده است.',
  daily_quota: 'سهمیه امروز تکمیل شده است. فردا دوباره امتحان کنید.',
  slow_down: 'چند ثانیه صبر کنید و دوباره بفرستید.',
  provider_busy: 'سرویس هوشی شلوغ است. کمی بعد امتحان کنید.',
  provider_access: 'دسترسی مربی به هوشی در حال حاضر برقرار نیست.',
  provider_timeout: 'پاسخ مربی بیش از حد طول کشید. دوباره امتحان کنید.',
  provider_error: 'مربی نتوانست پاسخ بدهد. دوباره امتحان کنید.',
  network: 'ارتباط با مربی برقرار نشد. اینترنت را بررسی کنید.'
};

const providerSteps = {
  transcription: 'تبدیل گفتار به متن',
  chat: 'ساخت پاسخ مربی',
  speech: 'ساخت صدای پاسخ'
};

function diagnostic(detail) {
  if (!detail || !Object.hasOwn(providerSteps, detail.stage)) return '';
  const status = Number.isInteger(detail.providerStatus)
    ? '، کد هوشی ' + detail.providerStatus : '، پاسخی از هوشی دریافت نشد';
  return ' (' + providerSteps[detail.stage] + status + ')';
}

async function api(path, signal, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/' + path, {
    method: 'POST',
    headers,
    body: body && JSON.stringify(body),
    cache: 'no-store',
    credentials: 'same-origin',
    signal
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || 'network');
    error.detail = result.detail;
    throw error;
  }
  return result;
}

function base64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export async function encodeWav(clip) {
  const Context = window.AudioContext || window.webkitAudioContext;
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Context || !Offline) throw new Error('invalid_audio');
  const context = new Context();
  let decoded;
  try {
    decoded = await context.decodeAudioData(await clip.arrayBuffer());
  } catch {
    throw new Error('invalid_audio');
  } finally {
    await context.close().catch(() => {});
  }

  const samples = Math.min(RECORD_MS * SAMPLE_RATE / 1000, Math.floor(decoded.duration * SAMPLE_RATE));
  if (!samples) throw new Error('invalid_audio');
  const offline = new Offline(1, samples, SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const signal = (await offline.startRendering()).getChannelData(0);
  const wav = new DataView(new ArrayBuffer(44 + samples * 2));
  wav.setUint32(0, 0x52494646);
  wav.setUint32(4, wav.byteLength - 8, true);
  wav.setUint32(8, 0x57415645);
  wav.setUint32(12, 0x666d7420);
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, SAMPLE_RATE, true);
  wav.setUint32(28, SAMPLE_RATE * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  wav.setUint32(36, 0x64617461);
  wav.setUint32(40, samples * 2, true);
  signal.forEach((sample, index) => {
    const normalized = Math.max(-1, Math.min(1, sample));
    wav.setInt16(44 + index * 2, normalized * (normalized < 0 ? 32768 : 32767), true);
  });
  return base64(new Uint8Array(wav.buffer));
}

export function setupCoach(container, role) {
  const elements = Object.fromEntries(Array.from(container.querySelectorAll('[id]'), element => [element.id, element]));
  const {
    record, voiceLabel, voiceStatus, clip: preview, discard, sendVoice, question, ask,
    pilotForm, pilotCode, pilotEnter, pilotExit, coachStatus, messages, composer
  } = elements;
  const lifecycle = new AbortController();
  const history = [];
  const replyUrls = [];
  let recording;
  let previewUrl;
  let clip;
  let busy = false;
  let checkingSession = true;
  let signedIn = false;

  function syncControls() {
    const microphoneActive = Boolean(recording);
    record.disabled = busy || (microphoneActive && recording.recorder?.state !== 'recording');
    voiceLabel.textContent = recording?.recorder?.state === 'recording'
      ? 'برای پایان لمس کن' : 'برای صحبت لمس کن';
    record.classList.toggle('recording', recording?.recorder?.state === 'recording');
    record.setAttribute('aria-label', recording?.recorder?.state === 'recording' ? 'پایان ضبط' : 'شروع ضبط');
    sendVoice.hidden = !clip;
    sendVoice.disabled = busy || !signedIn || microphoneActive;
    discard.hidden = !clip;
    discard.disabled = busy;
    pilotForm.hidden = checkingSession || signedIn;
    pilotExit.hidden = !signedIn;
    pilotExit.disabled = busy || microphoneActive;
    pilotEnter.disabled = checkingSession || busy || microphoneActive;
    ask.disabled = busy || microphoneActive || !signedIn;
  }

  function clearClip() {
    preview.pause();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = undefined;
    clip = undefined;
    preview.removeAttribute('src');
    preview.hidden = true;
  }

  function stopTracks(item) {
    item.stream?.getTracks().forEach(track => track.stop());
    clearTimeout(item.timer);
  }

  function clearHistory() {
    for (const audio of messages.querySelectorAll('audio')) audio.pause();
    for (const url of replyUrls.splice(0)) URL.revokeObjectURL(url);
    history.length = 0;
    messages.replaceChildren();
    messages.hidden = true;
  }

  function showTurn(result) {
    history.push({ role: 'user', content: result.question }, { role: 'assistant', content: result.answer });
    const turn = document.createElement('div');
    turn.className = 'coach-turn';
    for (const [label, text] of [['شما', result.question], ['مربی', result.answer]]) {
      const row = document.createElement('p');
      const title = document.createElement('strong');
      title.textContent = label + ' ';
      row.append(title, document.createTextNode(text));
      turn.append(row);
    }

    let audio;
    if (result.audio) {
      const clip = Uint8Array.from(atob(result.audio), character => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([clip], { type: 'audio/mpeg' }));
      replyUrls.push(url);
      audio = document.createElement('audio');
      audio.src = url;
      audio.controls = true;
      audio.setAttribute('aria-label', 'پاسخ صوتی مربی');
      turn.append(audio);
    }
    messages.hidden = false;
    messages.append(turn);
    if (audio) {
      audio.play().catch(() => {
        if (!lifecycle.signal.aborted) coachStatus.textContent = 'برای شنیدن پاسخ، دکمه پخش را بزنید.';
      });
    }
  }

  function handleError(error, output) {
    if (lifecycle.signal.aborted) return;
    if (error.message === 'unauthorized') {
      signedIn = false;
      clearHistory();
      coachStatus.textContent = errors.unauthorized;
    }
    output.textContent = (errors[error.message] || errors.network) + diagnostic(error.detail);
  }

  async function send(data, output) {
    if (busy || recording || !signedIn) return;
    busy = true;
    syncControls();
    coachStatus.textContent = '';
    output.textContent = data.audio ? 'در حال پردازش گفتار و آماده کردن پاسخ…' : 'مربی دارد پاسخ را آماده می‌کند…';
    for (const audio of messages.querySelectorAll('audio')) audio.pause();
    preview.pause();
    try {
      const payload = data.audio ? { audio: await encodeWav(data.audio) } : data;
      if (lifecycle.signal.aborted) return;
      const result = await api('turn', lifecycle.signal, {
        body: { ...payload, role, history: history.slice(-4) }
      });
      if (lifecycle.signal.aborted) return;
      showTurn(result);
      if (data.audio) clearClip();
      else question.value = '';
      output.textContent = result.audioError
        ? 'پاسخ متنی آماده است. ساخت صدا این بار موفق نبود.' + diagnostic(result.audioErrorDetail)
        : 'پاسخ آماده است.';
    } catch (error) {
      handleError(error, output);
    } finally {
      busy = false;
      syncControls();
    }
  }

  pilotForm.onsubmit = async event => {
    event.preventDefault();
    if (busy || recording) return;
    const token = pilotCode.value.trim();
    pilotCode.value = '';
    busy = true;
    syncControls();
    coachStatus.textContent = 'در حال بررسی کد ورود…';
    try {
      const result = await api('session', lifecycle.signal, { token });
      if (!result.ok) throw new Error('pilot_unavailable');
      if (lifecycle.signal.aborted) return;
      signedIn = true;
      coachStatus.textContent = 'مربی آماده گفت‌وگو است.';
    } catch (error) {
      handleError(error, coachStatus);
    } finally {
      busy = false;
      syncControls();
    }
  };

  pilotExit.onclick = async () => {
    if (busy || recording) return;
    busy = true;
    syncControls();
    try {
      await api('logout', lifecycle.signal);
      if (lifecycle.signal.aborted) return;
      signedIn = false;
      clearHistory();
      clearClip();
      question.value = '';
      voiceStatus.textContent = '';
      coachStatus.textContent = 'از مربی خارج شدی.';
    } catch (error) {
      handleError(error, coachStatus);
    } finally {
      busy = false;
      syncControls();
    }
  };

  record.onclick = async () => {
    if (recording?.recorder?.state === 'recording') {
      recording.recorder.stop();
      syncControls();
      return;
    }
    if (busy || recording) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      voiceStatus.textContent = 'مرورگر شما ضبط صدا را پشتیبانی نمی‌کند.';
      return;
    }

    clearClip();
    for (const audio of messages.querySelectorAll('audio')) audio.pause();
    const item = {};
    recording = item;
    syncControls();
    voiceStatus.textContent = 'درخواست اجازه میکروفون…';
    try {
      item.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
      });
      if (lifecycle.signal.aborted) {
        stopTracks(item);
        return;
      }
      const supported = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus']
        .find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(item.stream, supported ? { mimeType: supported } : {});
      item.recorder = recorder;
      const chunks = [];
      recorder.ondataavailable = event => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onerror = () => {
        stopTracks(item);
        recording = undefined;
        voiceStatus.textContent = 'ضبط ناموفق بود. دوباره امتحان کنید.';
        syncControls();
      };
      recorder.onstop = () => {
        stopTracks(item);
        if (lifecycle.signal.aborted || recording !== item) return;
        recording = undefined;
        if (chunks.length) {
          clip = new Blob(chunks, { type: recorder.mimeType || chunks[0].type });
          previewUrl = URL.createObjectURL(clip);
          preview.src = previewUrl;
          preview.hidden = false;
          voiceStatus.textContent = 'ضبط آماده است. می‌توانید آن را گوش کنید یا برای مربی بفرستید.';
        } else {
          voiceStatus.textContent = 'صدایی ضبط نشد. دوباره امتحان کنید.';
        }
        syncControls();
      };
      recorder.start();
      item.timer = setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop();
      }, RECORD_MS);
      voiceStatus.textContent = 'در حال ضبط… حداکثر ۳۰ ثانیه';
    } catch {
      stopTracks(item);
      recording = undefined;
      if (!lifecycle.signal.aborted) {
        voiceStatus.textContent = 'میکروفون در دسترس نیست. اجازه مرورگر را بررسی کنید.';
      }
    }
    syncControls();
  };

  discard.onclick = () => {
    clearClip();
    voiceStatus.textContent = 'صدا حذف شد.';
    syncControls();
  };
  sendVoice.onclick = () => send({ audio: clip }, voiceStatus);
  composer.onsubmit = event => {
    event.preventDefault();
    if (question.value.trim()) send({ text: question.value.trim() }, coachStatus);
  };
  syncControls();
  api('session', lifecycle.signal)
    .then(result => {
      if (!lifecycle.signal.aborted) signedIn = result.ok === true;
    })
    .catch(() => {
      // An expired or missing session is the normal logged-out state.
    })
    .finally(() => {
      if (lifecycle.signal.aborted) return;
      checkingSession = false;
      syncControls();
    });

  return () => {
    lifecycle.abort();
    if (recording) {
      const { recorder } = recording;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      stopTracks(recording);
    }
    clearClip();
    clearHistory();
    pilotCode.value = '';
  };
}
