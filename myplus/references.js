import { encodeWav } from './coach.js';

const messages = {
  reference_unavailable: 'برای فعال‌سازی، کد اختصاصی بانک دانش باید در تنظیمات پایلوت ثبت شود.',
  reference_unauthorized: 'با کد اختصاصی مدیر وارد شو.',
  invalid_reference: 'موضوع و متن را بررسی کن. سقف متن ۱۵۰۰ کاراکتر است.',
  reference_full: 'ظرفیت فعلی بانک دانش تکمیل شده است.',
  reference_conflict: 'این نسخه ذخیره قبلی دارد. پیش‌نویس را بررسی کن و دوباره ذخیره کن.',
  empty_audio: 'گفتار قابل تشخیص نبود. دوباره ضبط کن.',
  daily_quota: 'سهمیه تبدیل صدا برای امروز تمام شده است.',
  slow_down: 'چند ثانیه صبر کن و دوباره بزن.'
};

export function setupReferences(view) {
  const get = id => view.querySelector('#' + id);
  const login = get('referenceLogin');
  const editor = get('referenceEditor');
  const status = get('referenceStatus');
  const record = get('referenceRecord');
  const convert = get('referenceConvert');
  const player = get('referencePlayer');
  const topic = get('referenceTopic');
  const text = get('referenceText');
  const save = get('referenceSave');
  const list = get('referenceList');
  const logout = get('referenceLogout');
  const lifecycle = new AbortController();
  let signedIn = false;
  let busy = false;
  let mic;
  let clip;
  let url;
  let pendingSave;

  function sync() {
    login.hidden = signedIn;
    editor.hidden = !signedIn;
    list.hidden = !signedIn;
    login.querySelector('button').disabled = busy;
    logout.disabled = busy || Boolean(mic);
    record.disabled = busy || Boolean(mic && mic.recorder?.state !== 'recording');
    record.textContent = mic?.recorder?.state === 'recording' ? 'پایان ضبط' : 'شروع ضبط';
    convert.disabled = !clip || busy || Boolean(mic);
    save.disabled = busy || Boolean(mic);
    topic.disabled = busy;
    text.disabled = busy;
  }

  async function call(path, { token, body } = {}) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch('/api/reference/' + path, {
      method: 'POST', credentials: 'same-origin', headers, body: body && JSON.stringify(body),
      cache: 'no-store', signal: lifecycle.signal
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'network');
    return result;
  }

  async function run(action, checking = false) {
    if (busy) return;
    busy = true;
    sync();
    try {
      await action();
    } catch (error) {
      if (lifecycle.signal.aborted) return;
      if (error.message === 'reference_unauthorized') signedIn = false;
      if (!(checking && error.message === 'reference_unauthorized')) {
        status.textContent = messages[error.message] || 'عملیات انجام نشد. چند لحظه دیگر دوباره امتحان کن.';
      }
    } finally {
      busy = false;
      if (!lifecycle.signal.aborted) sync();
    }
  }

  function showEntries(entries) {
    const rows = entries.map(entry => {
      const row = document.createElement('details');
      const title = document.createElement('summary');
      title.textContent = entry.topic;
      const content = document.createElement('p');
      content.textContent = entry.text;
      row.append(title, content);
      return row;
    });
    get('referenceEntries').replaceChildren(...rows);
    get('referenceEmpty').hidden = rows.length > 0;
  }

  async function refresh(token) {
    const result = await call('list', { token });
    if (lifecycle.signal.aborted) return;
    showEntries(result.entries);
    signedIn = true;
  }

  function clearClip() {
    player.pause();
    player.removeAttribute('src');
    player.hidden = true;
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    clip = undefined;
  }

  function stop(item) {
    clearTimeout(item.timer);
    item.stream?.getTracks().forEach(track => track.stop());
  }

  login.onsubmit = event => {
    event.preventDefault();
    const input = get('referenceToken');
    const token = input.value.trim();
    input.value = '';
    status.textContent = '';
    run(() => refresh(token));
  };

  logout.onclick = () => run(async () => {
    await call('logout');
    signedIn = false;
    clearClip();
    topic.value = '';
    text.value = '';
    pendingSave = undefined;
    status.textContent = 'از بانک دانش خارج شدی.';
  });

  record.onclick = async () => {
    if (mic?.recorder?.state === 'recording') {
      mic.recorder.stop();
      sync();
      return;
    }
    if (busy || mic) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      status.textContent = 'ضبط صدا در این مرورگر در دسترس نیست.';
      return;
    }
    clearClip();
    const item = {};
    mic = item;
    status.textContent = 'درخواست اجازه میکروفون…';
    sync();
    try {
      item.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (lifecycle.signal.aborted) {
        stop(item);
        return;
      }
      const chunks = [];
      const recorder = new MediaRecorder(item.stream);
      item.recorder = recorder;
      recorder.ondataavailable = event => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onerror = () => {
        stop(item);
        if (mic !== item || lifecycle.signal.aborted) return;
        mic = undefined;
        status.textContent = 'ضبط انجام نشد.';
        sync();
      };
      recorder.onstop = () => {
        stop(item);
        if (mic !== item || lifecycle.signal.aborted) return;
        mic = undefined;
        if (chunks.length) {
          clip = new Blob(chunks, { type: recorder.mimeType || chunks[0].type });
          url = URL.createObjectURL(clip);
          player.src = url;
          player.hidden = false;
        }
        status.textContent = clip ? 'ضبط آماده تبدیل به متن است.' : 'صدایی ضبط نشد.';
        sync();
      };
      recorder.start();
      item.timer = setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop();
      }, 30000);
      status.textContent = 'در حال ضبط… تا ۳۰ ثانیه';
    } catch {
      stop(item);
      mic = undefined;
      if (lifecycle.signal.aborted) return;
      status.textContent = 'میکروفون در دسترس نیست. اجازه مرورگر را بررسی کن.';
    }
    sync();
  };

  convert.onclick = () => run(async () => {
    status.textContent = 'در حال تبدیل گفتار به متن…';
    const audio = await encodeWav(clip);
    if (lifecycle.signal.aborted) return;
    const result = await call('transcribe', { body: { audio } });
    if (lifecycle.signal.aborted) return;
    const combined = [text.value.trim(), result.text].filter(Boolean).join('\n');
    text.value = combined;
    clearClip();
    status.textContent = combined.length > 1500
      ? 'متن را پیش از ذخیره به ۱۵۰۰ کاراکتر یا کمتر کوتاه کن.'
      : 'متن را مرور کن، موضوع را بنویس و بعد ذخیره کن.';
  });

  get('referenceDraft').onsubmit = event => {
    event.preventDefault();
    if (mic || busy) return;
    run(async () => {
      const draft = { topic: topic.value.trim(), text: text.value.trim() };
      if (pendingSave?.topic !== draft.topic || pendingSave?.text !== draft.text) {
        pendingSave = { id: crypto.randomUUID(), ...draft };
      }
      try {
        await call('save', { body: pendingSave });
      } catch (error) {
        if (error.message === 'reference_conflict') pendingSave = undefined;
        throw error;
      }
      if (lifecycle.signal.aborted) return;
      pendingSave = undefined;
      topic.value = '';
      text.value = '';
      clearClip();
      status.textContent = 'ذخیره شد. مربی می‌تواند از این مرجع استفاده کند.';
      await refresh();
    });
  };

  run(() => refresh(), true);
  return () => {
    lifecycle.abort();
    if (mic) {
      if (mic.recorder && mic.recorder.state !== 'inactive') mic.recorder.stop();
      stop(mic);
    }
    clearClip();
  };
}
