import { normalizeLanguage } from "../../../core/translation/chrome.js";
import { hasWeakDefinitions } from "../../../core/definition/index.js";
import { normalizeWord } from "../../../core/word.js";
import { ICONS } from "../../icons.js";

const SESSION_KEY = "definition.session";

const TEMPLATE = `
  <section class="card definition-intro">
    <label class="definition-label" for="definition-word" data-el="wordLabel">Word</label>
    <div class="definition-input-row">
      <input id="definition-word" data-el="word" type="text" autocomplete="off" spellcheck="false" />
      <button type="button" data-el="lookup">Look up</button>
    </div>
    <div class="definition-language-choice" data-el="languageChoice" hidden>
      <div class="definition-input-row">
        <select id="definition-language" data-el="language"></select>
        <button type="button" data-el="languageLookup">Look up</button>
      </div>
    </div>
  </section>
  <section class="card definition-result" data-el="result" aria-live="polite">
    <p class="definition-message" data-el="message"></p>
    <div data-el="content" hidden>
      <section class="definition-pronunciation">
        <div>
          <h1 class="definition-word" data-el="heading"></h1>
          <p class="definition-meta" data-el="meta"></p>
          <p class="definition-gloss" data-el="gloss" hidden></p>
          <p class="definition-equivalent" data-el="equivalent" hidden></p>
          <p class="definition-field" data-el="phonetic" hidden></p>
        </div>
        <div class="definition-result-actions">
          <button type="button" class="definition-save" data-el="save" hidden>
            <span data-el="saveIcon" aria-hidden="true"></span><span data-el="saveLabel"></span>
          </button>
          <button type="button" class="definition-pronounce" data-el="pronounce" aria-pressed="false">
            ${ICONS.microphone}
          </button>
        </div>
      </section>
      <p class="definition-save-status" data-el="saveStatus" role="status" aria-live="polite"></p>
      <div data-el="entries"></div>
      <section class="definition-synonym-section" data-el="synonymSection" hidden>
        <h3 data-el="synonymsTitle"></h3>
        <div class="definition-synonyms" data-el="synonyms"></div>
      </section>
      <p class="definition-attribution" data-el="attribution"></p>
      <p class="definition-attribution" data-el="audioAttribution"></p>
    </div>
  </section>
`;

function reliablePageLanguage(value) {
  const code = normalizeLanguage(value);
  return code && !["und", "mul", "zxx"].includes(code) ? code : null;
}

export default {
  async mount(root, ctx) {
    const { bridge, dictionary, pronunciation, i18n, translator, sidepanelSelection, storage, learn } = ctx;
    const href = new URL("./definition.css", import.meta.url).href;
    if (!document.querySelector(`link[href="${href}"]`)) {
      const link = document.createElement("link");
      link.rel = "stylesheet"; link.href = href; document.head.append(link);
    }
    root.innerHTML = TEMPLATE;
    const el = Object.fromEntries([...root.querySelectorAll("[data-el]")].map((node) => [node.dataset.el, node]));
    const saved = await storage.get(SESSION_KEY, {});
    const state = {
      active: false, word: saved.word || "", pageLang: saved.pageLang || "", sourceLanguage: saved.sourceLanguage || "",
      result: saved.result || null, request: 0, manual: Boolean(saved.manual), audio: null, pageAudioActive: false, pageAudioStatus: "idle", pageAudioTabId: null,
      message: saved.message || "", definitionReady: Boolean(saved.result),
      save: { identity: "", recordId: "", record: null, status: "hidden", lookupToken: 0, mutationToken: 0 },
      flashcardMutation: null,
    };

    const t = (key) => i18n.t(key);
    const persist = () => storage.set(SESSION_KEY, {
      word: state.word, pageLang: state.pageLang, sourceLanguage: state.sourceLanguage,
      result: state.result, manual: state.manual, message: state.message,
    }).catch((error) => console.error("[PolyLingo] couldn't save Define state:", error));

    function hasVocabularyCandidate(result = state.result) {
      return Boolean(result && String(result.word || "").trim() && String(result.sourceLanguage || "").trim()
        && Array.isArray(result.entries)
        && result.entries.some((entry) => Array.isArray(entry?.senses)
          && entry.senses.some((sense) => String(sense?.definition || "").trim())));
    }

    function currentVocabularySnapshot() {
      const result = state.result;
      if (!state.definitionReady || !hasVocabularyCandidate(result)) return null;
      return {
        word: result.word,
        language: {
          code: result.sourceLanguage,
          name: i18n.languageName(result.sourceLanguage, result.sourceLanguage),
        },
        definition: result,
        summaryLanguage: i18n.resolvedLocale,
        pronunciation: result.pronunciation || null,
      };
    }

    function invalidateSaveState() {
      state.save.lookupToken++;
      state.save.mutationToken++;
      state.save.identity = "";
      state.save.recordId = "";
      state.save.record = null;
      state.save.status = "hidden";
      el.saveStatus.textContent = "";
      el.saveStatus.dataset.kind = "";
    }

    function renderSaveControl() {
      const snapshot = currentVocabularySnapshot();
      if (!snapshot) {
        if (!hasVocabularyCandidate()) { el.save.hidden = true; return; }
        el.save.hidden = false;
        el.save.disabled = true;
        el.saveIcon.innerHTML = ICONS.flag;
        el.saveLabel.textContent = t("save");
        el.save.setAttribute("aria-label", t("save"));
        el.save.title = t("save");
        el.save.setAttribute("aria-busy", "true");
        return;
      }
      const identity = learn.vocabularyIdentity(snapshot);
      const status = state.save.identity === identity ? state.save.status : "checking";
      if (status === "unavailable") { el.save.hidden = true; return; }
      const saved = status === "saved" || status === "unsaving";
      const pending = ["checking", "saving", "unsaving"].includes(status);
      el.save.hidden = false;
      el.save.disabled = pending;
      el.saveIcon.innerHTML = saved ? ICONS.flagFilled : ICONS.flag;
      el.saveLabel.textContent = saved ? t("unsave") : t("save");
      el.save.setAttribute("aria-label", saved ? t("unsave") : t("save"));
      el.save.title = saved ? t("unsave") : t("save");
      el.save.setAttribute("aria-busy", String(pending));
    }

    async function refreshSaveState() {
      const snapshot = currentVocabularySnapshot();
      if (!snapshot) { invalidateSaveState(); renderSaveControl(); return; }
      const identity = learn.vocabularyIdentity(snapshot);
      if (state.save.identity === identity && state.save.status !== "hidden") { renderSaveControl(); return; }
      const lookupToken = ++state.save.lookupToken;
      state.save.identity = identity;
      state.save.recordId = "";
      state.save.record = null;
      state.save.status = "checking";
      renderSaveControl();
      try {
        const record = await learn.findSavedVocabulary(identity);
        if (lookupToken !== state.save.lookupToken || state.save.identity !== identity) return;
        state.save.recordId = record?.id || "";
        state.save.record = record || null;
        state.save.status = record ? "saved" : "unsaved";
      } catch {
        if (lookupToken !== state.save.lookupToken || state.save.identity !== identity) return;
        state.save.status = "unavailable";
        el.saveStatus.textContent = t("vocabularySaveUnavailable");
        el.saveStatus.dataset.kind = "error";
      }
      renderSaveControl();
      if (state.result) renderDefinitionEntries(state.result);
    }

    function showSaveStatus(message, kind = "") {
      el.saveStatus.textContent = message;
      el.saveStatus.dataset.kind = kind;
    }
    function localizeStatic() {
      el.wordLabel.textContent = t("definitionWord");
      el.word.placeholder = t("definitionWordPlaceholder");
      el.lookup.textContent = t("definitionLookup");
      el.language.setAttribute("aria-label", t("definitionChooseLanguage"));
      el.languageLookup.textContent = t("definitionLookup");
      el.word.value = state.word;
      if (state.result) renderResult(state.result);
      else if (state.message) showMessage(state.message);
      else hideResult();
    }

    function hideResult() {
      stopPronunciation();
      state.definitionReady = false;
      invalidateSaveState();
      el.result.hidden = true;
      el.content.hidden = true;
      el.message.textContent = "";
      state.message = "";
      persist();
    }

    function showMessage(message) {
      stopPronunciation();
      state.definitionReady = false;
      invalidateSaveState();
      el.result.hidden = false;
      el.content.hidden = true;
      el.message.hidden = false;
      el.message.textContent = message;
      state.message = message;
      persist();
    }

    function hideLanguageChoice() {
      el.languageChoice.hidden = true;
      el.language.replaceChildren();
    }

    const flashcardDefinitionKey = (entryIndex, senseIndex) => `${entryIndex}:${senseIndex}`;
    function flashcardPartAbbreviation(part) {
      const abbreviations = {
        en: { noun: "n", verb: "v", adjective: "adj", adverb: "adv", pronoun: "pron", preposition: "prep", conjunction: "conj", interjection: "interj", determiner: "det", article: "art", numeral: "num", properNoun: "prop.n" },
        es: { noun: "s.", verb: "v.", adjective: "adj.", adverb: "adv.", pronoun: "pron.", preposition: "prep.", conjunction: "conj.", interjection: "interj.", determiner: "det.", article: "art.", numeral: "num.", properNoun: "n.p." },
        fr: { noun: "n.", verb: "v.", adjective: "adj.", adverb: "adv.", pronoun: "pron.", preposition: "prép.", conjunction: "conj.", interjection: "interj.", determiner: "dét.", article: "art.", numeral: "num.", properNoun: "n.pr." },
        de: { noun: "Subst.", verb: "Verb", adjective: "Adj.", adverb: "Adv.", pronoun: "Pron.", preposition: "Präp.", conjunction: "Konj.", interjection: "Interj.", determiner: "Det.", article: "Art.", numeral: "Num.", properNoun: "Eigenn." },
        pt: { noun: "s.", verb: "v.", adjective: "adj.", adverb: "adv.", pronoun: "pron.", preposition: "prep.", conjunction: "conj.", interjection: "interj.", determiner: "det.", article: "art.", numeral: "num.", properNoun: "n.p." },
        zh: { noun: "名", verb: "动", adjective: "形", adverb: "副", pronoun: "代", preposition: "介", conjunction: "连", interjection: "叹", determiner: "限定", article: "冠", numeral: "数", properNoun: "专名" },
        ja: { noun: "名", verb: "動", adjective: "形", adverb: "副", pronoun: "代", preposition: "前", conjunction: "接", interjection: "感", determiner: "限定", article: "冠", numeral: "数", properNoun: "固有名" },
        ko: { noun: "명", verb: "동", adjective: "형", adverb: "부", pronoun: "대", preposition: "전", conjunction: "접", interjection: "감", determiner: "한정", article: "관", numeral: "수", properNoun: "고유명" },
      };
      return abbreviations[i18n.resolvedLocale]?.[part] || abbreviations.en[part] || part;
    }
    function flashcardLine(entry, sense) {
      return `(${flashcardPartAbbreviation(entry.partOfSpeech)}) ${sense.definition}`;
    }
    function summaryLines(record, result) {
      const entries = Array.isArray(result?.entries) ? result.entries : [];
      return (record?.flashcardSummary || []).map((item) => {
        const entry = entries[item.entryIndex];
        const sense = entry?.senses?.[item.senseIndex];
        return {
          ...item,
          definition: entry && sense ? sense.definition : item.definition,
          key: String(item.key || flashcardDefinitionKey(item.entryIndex, item.senseIndex)),
          line: entry && sense ? flashcardLine(entry, sense) : `(${flashcardPartAbbreviation(item.partOfSpeech)}) ${item.definition}`,
        };
      });
    }
    function usedFlashcardKeys(record, result) {
      if (!record) return new Set();
      if (record.definitionCustomized || String(record.editableDefinition || "").trim()) return new Set(record.manualDefinitionRefs || []);
      return new Set(summaryLines(record, result).map((item) => item.key));
    }
    function defaultFlashcardKeys(result) {
      const seen = new Set();
      const keys = new Set();
      for (const [entryIndex, entry] of (result?.entries || []).entries()) {
        if (seen.has(entry.partOfSpeech)) continue;
        const senseIndex = (entry.senses || []).findIndex((sense) => String(sense?.definition || "").trim());
        if (senseIndex < 0) continue;
        seen.add(entry.partOfSpeech);
        keys.add(flashcardDefinitionKey(entryIndex, senseIndex));
      }
      return keys;
    }
    async function toggleFlashcardDefinition(entryIndex, senseIndex) {
      const record = state.save.record;
      const entry = state.result?.entries?.[entryIndex];
      const sense = entry?.senses?.[senseIndex];
      if (!record || !entry || !sense || state.flashcardMutation) return;
      const key = flashcardDefinitionKey(entryIndex, senseIndex);
      const currentSummary = summaryLines(record, state.result);
      const currentKeys = new Set(currentSummary.map((item) => item.key));
      const used = usedFlashcardKeys(record, state.result);
      const wasUsed = used.has(key);
      const existing = currentSummary.find((item) => item.key === key);
      let flashcardSummary = currentSummary.map(({ line, ...item }) => item);
      let editableDefinition = String(record.editableDefinition || "").trim();
      let definitionCustomized = Boolean(record.definitionCustomized) || Boolean(editableDefinition);
      let manualDefinitionRefs = [...used];
      if (wasUsed) {
        if (!definitionCustomized && !defaultFlashcardKeys(state.result).has(key)) {
          flashcardSummary = flashcardSummary.filter((item) => String(item.key || flashcardDefinitionKey(item.entryIndex, item.senseIndex)) !== key);
        } else if (!definitionCustomized) {
          editableDefinition = currentSummary.filter((item) => item.key !== key).map((item) => item.line).join("\n");
          definitionCustomized = true;
        }
        else editableDefinition = editableDefinition.split("\n").filter((line) => line.trim() !== existing?.line?.trim()).join("\n").trim();
        manualDefinitionRefs = manualDefinitionRefs.filter((value) => value !== key);
        // Default first senses are always preserved for Restore original. Extra
        // senses are genuinely toggled off when their number is clicked.
        const isDefault = defaultFlashcardKeys(state.result).has(key);
        if (definitionCustomized && !isDefault) flashcardSummary = flashcardSummary.filter((item) => String(item.key || flashcardDefinitionKey(item.entryIndex, item.senseIndex)) !== key);
      } else {
        const line = flashcardLine(entry, sense);
        if (definitionCustomized) {
          editableDefinition = [editableDefinition, line].filter(Boolean).join("\n");
          manualDefinitionRefs = [...new Set([...manualDefinitionRefs, key])];
        }
        if (!currentKeys.has(key)) flashcardSummary.push({ partOfSpeech: entry.partOfSpeech, definition: sense.definition, entryIndex, senseIndex, key });
      }
      const mutation = { id: record.id, token: Date.now() };
      state.flashcardMutation = mutation;
      renderDefinitionEntries(state.result);
      try {
        const updated = await learn.updateVocabularyFlashcardState(record.id, { flashcardSummary, summaryLanguage: i18n.resolvedLocale, editableDefinition, definitionCustomized, manualDefinitionRefs });
        if (state.flashcardMutation !== mutation) return;
        if (!updated) throw new Error("Record is unavailable");
        state.save.record = updated;
        state.save.recordId = updated.id;
      } catch {
        if (state.flashcardMutation === mutation) showSaveStatus(t("vocabularySaveUnavailable"), "error");
      }
      if (state.flashcardMutation === mutation) state.flashcardMutation = null;
      renderDefinitionEntries(state.result);
    }
    function renderDefinitionEntries(result) {
      const record = state.save.status === "saved" ? state.save.record : null;
      const usedKeys = usedFlashcardKeys(record, result);
      el.entries.replaceChildren();
      for (const [entryIndex, entry] of (result.entries || []).entries()) {
        const section = document.createElement("section");
        section.className = "definition-entry";
        const part = document.createElement("h3");
        part.textContent = t(entry.partOfSpeech);
        const list = document.createElement("ol");
        for (const [senseIndex, sense] of (entry.senses || []).entries()) {
          const item = document.createElement("li");
          const key = flashcardDefinitionKey(entryIndex, senseIndex);
          if (record) {
            const number = document.createElement("button");
            number.type = "button"; number.className = "definition-sense-toggle";
            const selected = usedKeys.has(key);
            number.classList.toggle("is-selected", selected); number.setAttribute("aria-pressed", String(selected));
            number.setAttribute("aria-label", `${t("definition")} ${senseIndex + 1}`); number.title = number.getAttribute("aria-label");
            number.textContent = `${senseIndex + 1}.`; number.disabled = Boolean(state.flashcardMutation);
            number.addEventListener("click", () => toggleFlashcardDefinition(entryIndex, senseIndex)); item.append(number);
          } else item.append(`${senseIndex + 1}. `);
          const body = document.createElement("div"); body.className = "definition-sense-body"; body.append(sense.definition);
          if (sense.example) {
            const example = document.createElement("p"); example.className = "definition-example"; example.textContent = "“" + sense.example + "”"; body.append(example);
            if (sense.exampleTranslation) {
              const translated = document.createElement("p"); translated.className = "definition-example-translation"; translated.textContent = "“" + sense.exampleTranslation + "”"; body.append(translated);
            }
          }
          item.append(body); list.append(item);
        }
        section.append(part, list); el.entries.append(section);
      }
    }

    function showLanguageChoice(languages) {
      el.language.replaceChildren();
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = t("definitionChooseLanguage");
      el.language.append(placeholder);
      for (const code of languages) {
        const option = document.createElement("option");
        option.value = code;
        option.textContent = i18n.languageName(code, code);
        el.language.append(option);
      }
      el.languageChoice.hidden = false;
    }

    function renderResult(result) {
      el.result.hidden = false;
      el.message.hidden = true;
      el.content.hidden = false;
      el.heading.textContent = result.word;
      el.meta.textContent = t("detected") + " " + i18n.languageName(result.sourceLanguage, result.sourceLanguage);
      el.gloss.hidden = !result.gloss;
      el.gloss.textContent = result.gloss ? t("definitionTranslation") + ": " + result.gloss : "";
      el.equivalent.hidden = !result.englishEquivalent;
      el.equivalent.textContent = result.englishEquivalent
        ? t("definitionEnglishEquivalent") + ": " + result.englishEquivalent : "";
      el.phonetic.hidden = !result.phonetic;
      el.phonetic.textContent = result.phonetic ? t("definitionPhonetic") + ": /" + result.phonetic + "/" : "";
      el.pronounce.setAttribute("aria-label", t("pronouncePlay") + ": " + result.word);
      updatePronunciationAvailability();
      renderSaveControl();
      renderDefinitionEntries(result);
      el.synonyms.replaceChildren();
      el.synonymSection.hidden = !result.synonyms?.length;
      if (result.synonyms?.length) {
        el.synonymsTitle.textContent = t("definitionSynonyms");
        for (const synonym of result.synonyms) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "definition-synonym";
          chip.textContent = synonym;
          chip.setAttribute("aria-label", t("definitionSynonymLookup") + ": " + synonym);
          chip.addEventListener("click", () => lookup(synonym, "", {
            manual: true, sourceLanguage: result.definitionLookupLanguage || result.sourceLanguage,
          }));
          el.synonyms.append(chip);
        }
      }
      el.attribution.replaceChildren();
      for (const [index, attribution] of (result.attributions || []).entries()) {
        if (index) el.attribution.append(" · ");
        const source = document.createElement("a");
        source.href = attribution.url;
        source.target = "_blank";
        source.rel = "noopener";
        source.textContent = t("definitionSource") + ": " + attribution.name;
        el.attribution.append(source);
        if (attribution.license) {
          const license = document.createElement("a");
          license.href = attribution.licenseUrl;
          license.target = "_blank";
          license.rel = "license noopener";
          license.textContent = attribution.license;
          el.attribution.append(" · ", license);
        }
      }
      el.audioAttribution.replaceChildren();
      for (const [index, attribution] of (result.pronunciation?.attributions || []).entries()) {
        if (index) el.audioAttribution.append(" · ");
        const source = document.createElement("a");
        source.href = attribution.url; source.target = "_blank"; source.rel = "noopener";
        source.textContent = t("pronounceSource") + ": " + attribution.name
          + (attribution.author ? " (" + attribution.author + ")" : "");
        el.audioAttribution.append(source);
        if (attribution.license) {
          const license = document.createElement("a");
          license.href = attribution.licenseUrl || attribution.url; license.target = "_blank"; license.rel = "license noopener";
          license.textContent = attribution.license; el.audioAttribution.append(" · ", license);
        }
      }
      state.message = "";
      persist();
      if (currentVocabularySnapshot()) refreshSaveState();
    }

    function stopPronunciation() {
      // Only stop audio owned by this tab. Calling global speechSynthesis.cancel()
      // with no local audio can also cancel Full Page's offscreen narration.
      state.audio?.pause?.();
      state.audio = null;
      el.pronounce?.setAttribute("aria-pressed", "false");
      if (state.result) el.pronounce?.setAttribute("aria-label", t("pronouncePlay") + ": " + state.result.word);
    }

    function updatePronunciationAvailability() {
      const blocked = state.pageAudioActive;
      el.pronounce.disabled = blocked;
      el.pronounce.title = blocked ? t("otherAudioBlocked") : "";
      if (blocked) el.pronounce.setAttribute("aria-label", t("otherAudioBlocked"));
      else if (state.result) el.pronounce.setAttribute("aria-label", t("pronouncePlay") + ": " + state.result.word);
    }

    function playPronunciation() {
      if (state.pageAudioActive) return;
      const result = state.result;
      if (!result) return;
      if (state.audio) { stopPronunciation(); return; }
      // A paused Full Page session is intentionally retained for Resume.  Only
      // replace audio owned by another side-panel feature.
      window.dispatchEvent(new CustomEvent("lingua-side-audio-start", { detail: { owner: "definition" } }));
      const fallback = () => {
        const started = pronunciation.speakText(result.word, result.sourceLanguage, {
          onEnd: stopPronunciation, onError: stopPronunciation,
        });
        if (!started) showMessage(t("pronounceNoAudio"));
        else {
          state.audio = { pause: pronunciation.stopSpeech };
          el.pronounce.setAttribute("aria-pressed", "true");
          el.pronounce.setAttribute("aria-label", t("pronounceStop") + ": " + result.word);
        }
      };
      if (!result.pronunciation?.audio?.url) { fallback(); return; }
      pronunciation.stopSpeech();
      const audio = new Audio(result.pronunciation.audio.url);
      audio.onended = stopPronunciation;
      audio.onerror = fallback;
      state.audio = audio;
      audio.play().catch(fallback);
      el.pronounce.setAttribute("aria-pressed", "true");
      el.pronounce.setAttribute("aria-label", t("pronounceStop") + ": " + result.word);
    }

    async function translateText(text, from, to) {
      if (!text || from === to) return text;
      const response = await translator.translate({ text, from, to, concurrency: 1, allowChromeDownload: false });
      return response.text;
    }

    async function prepareResult(raw, sourceLanguage) {
      const interfaceLanguage = i18n.resolvedLocale;
      const definitionLanguage = raw.definitionLanguage || "en";
      const gloss = sourceLanguage === interfaceLanguage
        ? ""
        : await translateText(raw.word, sourceLanguage, interfaceLanguage);
      const entries = [];
      for (const entry of raw.entries) {
        const senses = [];
        for (const sense of entry.senses) {
          const definition = await translateText(sense.definition, "en", interfaceLanguage);
          const exampleTranslation = sense.example && definitionLanguage !== interfaceLanguage
            ? await translateText(sense.example, definitionLanguage, interfaceLanguage)
            : "";
          senses.push({ ...sense, definition, exampleTranslation });
        }
        entries.push({ ...entry, senses });
      }
      return { ...raw, sourceLanguage, gloss, entries };
    }

    function englishGlossCandidate(primary) {
      // English Wiktionary's language sections define foreign headwords in
      // English. A one-word gloss such as "oso → bear" is too thin to show as
      // a definition, but is an excellent key for the stronger English
      // dictionary provider.
      if (primary?.provider !== "wiktionary") return "";
      for (const entry of primary.entries || []) {
        for (const sense of entry.senses || []) {
          const candidate = normalizeWord(sense.definition);
          if (candidate) return candidate;
        }
      }
      return "";
    }

    async function strongEnglishDefinition(candidate) {
      if (!candidate) return null;
      const english = await dictionary.lookupDefinition({ word: candidate, sourceLanguage: "en" });
      return english.notFound || hasWeakDefinitions(english, candidate) ? null : english;
    }

    async function englishDictionaryFallback(word, sourceLanguage, primary) {
      if (sourceLanguage === "en" || (!primary?.notFound && !hasWeakDefinitions(primary, word))) return primary;
      try {
        // Prefer the native lookup's English gloss. Machine translation of an
        // isolated low-resource word can return the source word unchanged.
        let equivalent = englishGlossCandidate(primary);
        let english = await strongEnglishDefinition(equivalent);
        if (!english) {
          equivalent = normalizeWord(await translateText(word, sourceLanguage, "en"));
          english = await strongEnglishDefinition(equivalent);
        }
        if (!english) return primary;
        // Preserve the word the user selected and its source language. Only
        // the dictionary content comes from the stronger English provider.
        return {
          ...english,
          word,
          sourceLanguage,
          definitionLanguage: "en",
          definitionLookupLanguage: "en",
          englishEquivalent: equivalent,
          usedEnglishFallback: true,
        };
      } catch {
        // A fallback must never turn an otherwise displayable native result
        // into an error state.
        return primary;
      }
    }

    async function detectSource(word, pageLang) {
      const declared = reliablePageLanguage(pageLang);
      if (declared) return declared;
      const detected = await translator.detectLanguageDetails(word, { allowDownload: false });
      return detected?.confidence >= 0.8 ? detected.code : null;
    }

    async function lookup(word, pageLang = "", { manual = false, sourceLanguage: forcedLanguage = "" } = {}) {
      const valid = normalizeWord(word);
      state.result = null;
      if (!valid) {
        showMessage(word.trim() ? t("definitionOneWord") : t("definitionEmpty"));
        return;
      }
      const request = ++state.request;
      state.word = valid;
      state.pageLang = pageLang;
      state.manual = manual;
      state.message = "";
      persist();
      el.word.value = valid;
      hideLanguageChoice();
      showMessage(t("definitionLoading"));
      try {
        let sourceLanguage = forcedLanguage;
        let raw = null;
        if (!sourceLanguage) {
          sourceLanguage = await detectSource(valid, pageLang);
        }
        if (!sourceLanguage) {
          if (!manual) {
            if (request === state.request) showMessage(t("definitionLanguageUnknown"));
            return;
          }
          raw = await dictionary.lookupTypedDefinition({ word: valid });
          if (raw.ambiguous) {
            if (request === state.request) showLanguageChoice(raw.languages);
            return;
          }
          if (raw.notFound) {
            if (request === state.request) showMessage(t("definitionNotFound"));
            return;
          }
          sourceLanguage = raw.sourceLanguage;
        }
        raw ??= await dictionary.lookupDefinition({ word: valid, sourceLanguage });
        if (!forcedLanguage && sourceLanguage === "en") {
          // Keep a strong structured English definition (for example, café),
          // but do not let a weak English Wiktionary match hide a clear
          // source-language entry such as Spanish tío or tía.
          const alternative = await dictionary.preferredAccentedWordDefinition({
            word: valid,
            englishResult: raw,
          }).catch(() => null);
          if (alternative) {
            sourceLanguage = alternative.sourceLanguage;
            raw = alternative.result;
          }
        }
        // A one-word detector can occasionally favor the page/interface
        // language for an accentless or plural foreign word. If that exact
        // lookup has no result, retry the established typed-word path, which
        // can identify a valid Wiktionary language section or offer the
        // language chooser without replacing an explicit user choice.
        if (raw.notFound && manual && !forcedLanguage) {
          const fallback = await dictionary.lookupTypedDefinition({ word: valid });
          if (fallback.ambiguous) {
            if (request === state.request) showLanguageChoice(fallback.languages);
            return;
          }
          if (!fallback.notFound) {
            raw = fallback;
            sourceLanguage = fallback.sourceLanguage;
          }
        }
        raw = await englishDictionaryFallback(valid, sourceLanguage, raw);
        if (raw.notFound) {
          if (request === state.request) showMessage(t("definitionNotFound"));
          return;
        }
        const result = await prepareResult(raw, sourceLanguage);
        if (request !== state.request) return;
        state.sourceLanguage = sourceLanguage;
        state.result = result;
        state.definitionReady = false;
        invalidateSaveState();
        state.message = "";
        renderResult(result);
        pronunciation.lookupPronunciation({ word: valid, sourceLanguage }).then((pronunciationResult) => {
          if (request !== state.request || state.result !== result) return;
          result.pronunciation = pronunciationResult;
          if (!result.phonetic && pronunciationResult.phonetic) result.phonetic = pronunciationResult.phonetic;
          renderResult(result);
        }).catch((error) => console.error("[PolyLingo] pronunciation lookup failed:", error)).finally(() => {
          if (request !== state.request || state.result !== result) return;
          state.definitionReady = true;
          renderResult(result);
        });
      } catch (error) {
        if (request !== state.request) return;
        console.error("[PolyLingo] definition lookup failed:", error);
        showMessage(error?.rateLimited ? t("definitionRateLimit") : t("definitionUnavailable"));
      }
    }

    async function localizeRestoredDefinition(result, sourceLanguage, savedLanguage, request) {
      const targetLanguage = i18n.resolvedLocale;
      const definitionLanguage = savedLanguage || "auto";
      if (sourceLanguage === targetLanguage) result.gloss = "";
      else result.gloss = await translateText(result.word, sourceLanguage, targetLanguage);
      for (const entry of result.entries || []) {
        for (const sense of entry.senses || []) {
          if (request !== state.request || state.result !== result) return;
          sense.definition = await translateText(sense.definition, definitionLanguage, targetLanguage);
          if (sense.example) sense.exampleTranslation = sourceLanguage === targetLanguage
            ? ""
            : await translateText(sense.example, sourceLanguage, targetLanguage);
        }
      }
    }

    function restoreSavedDefinition(payload) {
      const word = normalizeWord(payload?.word || "");
      const sourceLanguage = String(payload?.language?.code || payload?.definition?.sourceLanguage || "").trim();
      const savedResult = payload?.definition;
      if (!word || !sourceLanguage || !hasVocabularyCandidate(savedResult)) {
        if (word) lookup(word, "", { manual: true, sourceLanguage });
        else showMessage(t("definitionUnavailable"));
        return;
      }
      const request = ++state.request;
      stopPronunciation();
      hideLanguageChoice();
      state.word = word;
      state.pageLang = "";
      state.sourceLanguage = sourceLanguage;
      state.manual = true;
      state.message = "";
      state.result = JSON.parse(JSON.stringify(savedResult));
      state.result.word = word;
      state.result.sourceLanguage = sourceLanguage;
      if (!state.result.pronunciation && payload.pronunciation) state.result.pronunciation = JSON.parse(JSON.stringify(payload.pronunciation));
      state.definitionReady = true;
      el.word.value = word;
      renderResult(state.result);
      localizeRestoredDefinition(state.result, sourceLanguage, String(payload.summaryLanguage || "").trim(), request)
        .then(() => {
          if (request !== state.request || !state.result) return;
          renderResult(state.result);
        })
        .catch((error) => console.error("[PolyLingo] couldn't localize saved definition:", error));
      requestAnimationFrame(() => { el.heading.tabIndex = -1; el.heading.focus(); });
    }

    function useSelection(text) {
      if (!state.active) return;
      const selected = String(text || "").trim();
      if (!selected) return;
      if (!normalizeWord(selected)) {
        state.result = null;
        el.word.value = selected;
        showMessage(t("definitionOneWord"));
        return;
      }
      // The page's declared language can differ from an individual selected
      // word. Use the same word-first path as the Look up button so a foreign
      // word on an English page is detected and defined immediately.
      lookup(selected, "", { manual: true });
    }

    el.lookup.addEventListener("click", () => lookup(el.word.value, "", { manual: true }));
    el.languageLookup.addEventListener("click", () => {
      if (el.language.value) lookup(el.word.value, "", { manual: true, sourceLanguage: el.language.value });
    });
    el.word.addEventListener("input", () => {
      state.request++;
      state.result = null;
      state.word = "";
      state.manual = true;
      state.message = "";
      persist();
      hideLanguageChoice();
      const valid = normalizeWord(el.word.value);
      if (!el.word.value.trim()) hideResult();
      else if (!valid) showMessage(t("definitionOneWord"));
      else hideResult();
    });
    el.word.addEventListener("keydown", (event) => {
      if (event.key === "Enter") lookup(el.word.value, "", { manual: true });
    });
    el.pronounce.addEventListener("click", playPronunciation);
    el.save.addEventListener("click", async () => {
      const snapshot = currentVocabularySnapshot();
      if (!snapshot) return;
      const identity = learn.vocabularyIdentity(snapshot);
      if (state.save.identity !== identity || !["saved", "unsaved"].includes(state.save.status)) return;
      const wasSaved = state.save.status === "saved";
      const mutationToken = ++state.save.mutationToken;
      state.save.status = wasSaved ? "unsaving" : "saving";
      renderSaveControl();
      try {
        const record = wasSaved
          ? await learn.removeSavedVocabulary(state.save.recordId || identity)
          : await learn.addSavedVocabulary(snapshot);
        if (mutationToken !== state.save.mutationToken || state.save.identity !== identity) return;
        state.save.recordId = wasSaved ? "" : record.id;
        state.save.record = wasSaved ? null : record;
        state.save.status = wasSaved ? "unsaved" : "saved";
        showSaveStatus(t(wasSaved ? "vocabularyUnsaved" : "vocabularySaved"));
      } catch {
        if (mutationToken !== state.save.mutationToken || state.save.identity !== identity) return;
        state.save.status = wasSaved ? "saved" : "unsaved";
        showSaveStatus(t("vocabularySaveUnavailable"), "error");
      }
      renderSaveControl();
      if (state.result) renderDefinitionEntries(state.result);
    });
    window.addEventListener("lingua-page-audio-start", stopPronunciation);
    window.addEventListener("lingua-side-audio-start", (event) => {
      if (event.detail?.owner !== "definition") stopPronunciation();
    });
    bridge.watchReadAloud(async (readState) => {
      const tab = await bridge.getActiveTab().catch(() => null);
      if (!tab?.id || readState?.tabId !== tab.id) return;
      state.pageAudioTabId = readState.tabId;
      state.pageAudioStatus = readState.status;
      state.pageAudioActive = readState.status === "playing"
        || (readState.status === "seeking" && Boolean(readState.willResume));
      updatePronunciationAvailability();
    });
    bridge.watchSelection((text, _tab, details) => useSelection(text, details));
    if (globalThis.chrome?.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" || !changes["learn.state"]) return;
        invalidateSaveState();
        renderSaveControl();
        refreshSaveState();
      });
    }
    // Selecting text in a definition must remain available for copying. A
    // deliberate double-click on a single word starts the next lookup instead.
    document.addEventListener("dblclick", (event) => {
      if (!state.active) return;
      const target = event.target instanceof Element ? event.target : event.target?.parentElement;
      if (!target?.closest?.(".definition-gloss,.definition-equivalent,.definition-entry li,.definition-example,.definition-example-translation")) return;
      const selected = normalizeWord(document.getSelection()?.toString());
      if (selected) lookup(selected, "", { manual: true });
    });
    i18n.subscribe(() => {
      localizeStatic();
      if (state.word) lookup(state.word, state.pageLang, { manual: state.manual });
    });
    localizeStatic();
    bridge.readAloudCommand({ action: "state" }).catch(() => {});

    return {
      async activate() {
        state.active = true;
        const restored = sidepanelSelection.takeDefinitionRestore();
        if (restored) { restoreSavedDefinition(restored); return; }
        const panelSelection = sidepanelSelection.take();
        if (normalizeWord(panelSelection)) {
          lookup(panelSelection, "", { manual: true });
          return;
        }
        const tab = await bridge.getActiveTab();
        const selection = await bridge.getSelectionText(tab);
        useSelection(selection?.ok ? selection.text : "", selection || {});
      },
      deactivate() { state.active = false; stopPronunciation(); },
    };
  },
};
