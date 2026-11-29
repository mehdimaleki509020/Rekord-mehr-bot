const MAX_ENTRIES = 4;
const stopWords = new Set(['برای', 'چطور', 'چگونه', 'کردن', 'میشه', 'کنیم', 'باید', 'کدام', 'چرا']);

function normalize(text) {
  return text.normalize('NFKC').toLowerCase()
    .replace(/ي|ى/g, 'ی').replace(/ك/g, 'ک')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function words(text) {
  return new Set(normalize(text).split(' ').filter(word => word.length >= 3 && !stopWords.has(word)));
}

function relevantEntries(raw, queryWords, requirePeriod) {
  if (typeof raw !== 'string' || raw.length > 24000) return [];
  let entries;
  try {
    entries = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];

  return entries.slice(0, 80)
    .filter(entry => typeof entry?.topic === 'string' && typeof entry.text === 'string' &&
      entry.topic.trim() && entry.text.trim() &&
      (!requirePeriod || (typeof entry.period === 'string' && entry.period.trim())))
    .map(entry => {
      const topic = entry.topic.trim().slice(0, 150);
      const text = entry.text.trim().slice(0, 650);
      const period = typeof entry.period === 'string' ? entry.period.trim().slice(0, 100) : '';
      const score = [...words(topic)].filter(word => queryWords.has(word)).length;
      return { topic, text, ...(period ? { period } : {}), score };
    })
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_ENTRIES)
    .map(({ score, ...entry }) => entry);
}

export function coachKnowledge(env, question, history) {
  const previousQuestion = history.at(-2)?.content ?? '';
  const query = words(question);
  if (query.size <= 3) {
    for (const word of words(previousQuestion)) query.add(word);
  }
  return JSON.stringify({
    owner_guidance: relevantEntries(env.MYPLUS_COACH_GUIDANCE, query, false),
    approved_file_facts: relevantEntries(env.MYPLUS_COACH_FILE_FACTS, query, true)
  });
}
