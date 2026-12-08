import * as storage from "./storage.js";
export const LEARN_STORAGE_KEY = "learn.state";
export const LEARN_SCHEMA_VERSION = 1;
let queue = Promise.resolve();
const text = (v) => String(v ?? "").trim();
const norm = (v) => text(v).normalize("NFKC").replace(/\s+/g, " ").toLocaleLowerCase();
const copy = (v) => v == null ? v : JSON.parse(JSON.stringify(v));
const lang = (v = {}) => ({ code: text(v.code), name: text(v.name) || text(v.code) });
function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0).toString(36); }
export const translationIdentity = (v) => [norm(v.sourceText), norm(v.targetText), norm(v.sourceLanguage?.code), norm(v.targetLanguage?.code)].join("\u0001");
// A vocabulary card represents one word in one language. Its rendered
// definitions may vary with the interface locale, so they must not be part of
// the identity used for Save/Unsave or duplicate prevention.
export const vocabularyIdentity = (v) => [norm(v.word), norm(v.language?.code)].join("\u0001");
const empty = () => ({ version: LEARN_SCHEMA_VERSION, translations: [], vocabulary: [] });
const senseKey = (entryIndex, senseIndex) => `${entryIndex}:${senseIndex}`;
function summary(d) {
  const seen = new Set();
  if (!Array.isArray(d?.entries)) return [];
  return d.entries.flatMap((entry, entryIndex) => {
    const partOfSpeech = text(entry?.partOfSpeech);
    const senseIndex = Array.isArray(entry?.senses) ? entry.senses.findIndex((sense) => text(sense?.definition)) : -1;
    const sense = senseIndex < 0 ? null : entry.senses[senseIndex];
    if (!partOfSpeech || !sense || seen.has(partOfSpeech)) return [];
    seen.add(partOfSpeech);
    return [{ partOfSpeech, definition: text(sense.definition), entryIndex, senseIndex, key: senseKey(entryIndex, senseIndex) }];
  });
}
function summaryItem(item, recordDefinition) {
  const partOfSpeech = text(item?.partOfSpeech), definitionText = text(item?.definition);
  if (!partOfSpeech || !definitionText) return null;
  let entry = Number.isInteger(item?.entryIndex) ? item.entryIndex : -1;
  let sense = Number.isInteger(item?.senseIndex) ? item.senseIndex : -1;
  if (entry < 0 || sense < 0) {
    for (const [entryIndex, candidate] of (Array.isArray(recordDefinition?.entries) ? recordDefinition.entries.entries() : [])) {
      const senseIndex = Array.isArray(candidate?.senses)
        ? candidate.senses.findIndex((candidateSense) => text(candidate?.partOfSpeech) === partOfSpeech && text(candidateSense?.definition) === definitionText)
        : -1;
      if (senseIndex >= 0) { entry = entryIndex; sense = senseIndex; break; }
    }
  }
  if (entry < 0 || sense < 0) return null;
  return { partOfSpeech, definition: definitionText, entryIndex: entry, senseIndex: sense, key: senseKey(entry, sense) };
}
function normalizeSummary(value, definition) {
  const incoming = Array.isArray(value) ? value.map((item) => summaryItem(item, definition)).filter(Boolean) : [];
  const byKey = new Map(incoming.map((item) => [item.key, item]));
  const defaults = summary(definition).map((item) => byKey.get(item.key) || item);
  const seen = new Set(defaults.map((item) => item.key));
  return [...defaults, ...incoming.filter((item) => !seen.has(item.key) && seen.add(item.key))];
}
function normalizeManualRefs(value, flashcardSummary) {
  const allowed = new Set(flashcardSummary.map((item) => item.key));
  return [...new Set((Array.isArray(value) ? value : []).map(text).filter((key) => allowed.has(key)))];
}
function tr(v) { if (!text(v?.sourceText) || !text(v?.targetText)) return null; const sourceLanguage = lang(v.sourceLanguage), targetLanguage = lang(v.targetLanguage), identity = translationIdentity({ ...v, sourceLanguage, targetLanguage }), createdAt = Number(v.createdAt) || Date.now(); return { id: text(v.id) || `tr_${hash(identity)}`, identity, sourceText: String(v.sourceText), targetText: String(v.targetText), sourceLanguage, targetLanguage, pronunciation: copy(v.pronunciation) || { source: null, target: null }, translationMetadata: copy(v.translationMetadata) ?? null, createdAt, updatedAt: Number(v.updatedAt) || createdAt }; }
function voc(v) { if (!text(v?.word) || !v.definition || typeof v.definition !== "object") return null; const definition = copy(v.definition), language = lang(v.language), identity = vocabularyIdentity({ ...v, language, definition }), createdAt = Number(v.createdAt) || Date.now(); const flashcardSummary = normalizeSummary(copy(v.flashcardSummary), definition); const editableDefinition = text(v.editableDefinition); return { id: text(v.id) || `voc_${hash(identity)}`, identity, word: text(v.word), language, definition, flashcardSummary, summaryLanguage: text(v.summaryLanguage), editableDefinition, definitionCustomized: Boolean(v.definitionCustomized) || Boolean(editableDefinition), manualDefinitionRefs: normalizeManualRefs(v.manualDefinitionRefs, flashcardSummary), pronunciation: copy(v.pronunciation) ?? copy(definition.pronunciation) ?? null, createdAt, updatedAt: Number(v.updatedAt) || createdAt }; }
function newest(records) { const result = new Map(); for (const record of records) { const old = result.get(record.identity); if (!old || Number(record.updatedAt) >= Number(old.updatedAt)) result.set(record.identity, record); } return [...result.values()]; }
function normalize(raw) { const r = raw && typeof raw === "object" ? raw : {}; const translations = (Array.isArray(r.translations) ? r.translations : []).map(tr).filter(Boolean); const vocabulary = (Array.isArray(r.vocabulary) ? r.vocabulary : []).map(voc).filter(Boolean); return { version: 1, translations: newest(translations), vocabulary: newest(vocabulary) }; }
export async function loadLearnState() { const raw = await storage.get(LEARN_STORAGE_KEY, empty()), normalized = normalize(raw); if (JSON.stringify(raw) !== JSON.stringify(normalized)) await storage.set(LEARN_STORAGE_KEY, normalized); return normalized; }
export async function saveLearnState(state) { const next = normalize(state); await storage.set(LEARN_STORAGE_KEY, next); return next; }
async function mutate(fn) { const op = queue.then(async () => { const state = await loadLearnState(), result = await fn(state); return { state: await saveLearnState(state), result }; }); queue = op.catch(() => {}); return op; }
export async function findSavedTranslation(v) { const id = typeof v === "string" ? v : translationIdentity(v); return (await loadLearnState()).translations.find((x) => x.identity === id || x.id === id) || null; }
export async function findSavedVocabulary(v) { const id = typeof v === "string" ? v : vocabularyIdentity(v); return (await loadLearnState()).vocabulary.find((x) => x.identity === id || x.id === id) || null; }
export async function addSavedTranslation(v) { const record = tr(v); if (!record) throw new TypeError("Translation needs source and target text"); return (await mutate((s) => { const old = s.translations.find((x) => x.identity === record.identity); if (!old) s.translations.push(record); return old || record; })).result; }
export async function removeSavedTranslation(id) { return (await mutate((s) => { const n = s.translations.length; s.translations = s.translations.filter((x) => x.id !== id && x.identity !== id); return n !== s.translations.length; })).result; }
export async function removeSavedTranslations(ids) { const targets = new Set((Array.isArray(ids) ? ids : [ids]).map((id) => String(id))); return (await mutate((s) => { const n = s.translations.length; s.translations = s.translations.filter((x) => !targets.has(x.id) && !targets.has(x.identity)); return n - s.translations.length; })).result; }
export async function addSavedVocabulary(v) { const record = voc(v); if (!record) throw new TypeError("Vocabulary needs word and definition"); return (await mutate((s) => { const old = s.vocabulary.find((x) => x.identity === record.identity); if (!old) s.vocabulary.push(record); return old || record; })).result; }
export async function removeSavedVocabulary(id) { return (await mutate((s) => { const n = s.vocabulary.length; s.vocabulary = s.vocabulary.filter((x) => x.id !== id && x.identity !== id); return n !== s.vocabulary.length; })).result; }
export async function removeSavedVocabularyItems(ids) { const targets = new Set((Array.isArray(ids) ? ids : [ids]).map((id) => String(id))); return (await mutate((s) => { const n = s.vocabulary.length; s.vocabulary = s.vocabulary.filter((x) => !targets.has(x.id) && !targets.has(x.identity)); return n - s.vocabulary.length; })).result; }
export async function updateVocabularyEditableDefinition(id, value) { return (await mutate((s) => { const r = s.vocabulary.find((x) => x.id === id || x.identity === id); if (!r) return null; r.editableDefinition = text(value); r.definitionCustomized = Boolean(r.editableDefinition); r.updatedAt = Date.now(); return r; })).result; }
export async function updateVocabularyFlashcardState(id, value = {}) { return (await mutate((s) => { const r = s.vocabulary.find((x) => x.id === id || x.identity === id); if (!r) return null; r.flashcardSummary = normalizeSummary(copy(value.flashcardSummary), r.definition); r.summaryLanguage = text(value.summaryLanguage) || r.summaryLanguage; r.editableDefinition = text(value.editableDefinition); r.definitionCustomized = Object.hasOwn(value, "definitionCustomized") ? Boolean(value.definitionCustomized) : Boolean(r.definitionCustomized || r.editableDefinition); r.manualDefinitionRefs = normalizeManualRefs(value.manualDefinitionRefs, r.flashcardSummary); r.updatedAt = Date.now(); return r; })).result; }
export async function translationsByLanguagePair() { const groups = new Map(); for (const r of (await loadLearnState()).translations) { const key = `${r.sourceLanguage.code}\u0001${r.targetLanguage.code}`; const g = groups.get(key) || { key, sourceLanguage: r.sourceLanguage, targetLanguage: r.targetLanguage, records: [] }; g.records.push(r); groups.set(key, g); } return [...groups.values()]; }
export async function vocabularyByLanguage() { const groups = new Map(); for (const r of (await loadLearnState()).vocabulary) { const g = groups.get(r.language.code) || { key: r.language.code, language: r.language, records: [] }; g.records.push(r); groups.set(r.language.code, g); } return [...groups.values()]; }
