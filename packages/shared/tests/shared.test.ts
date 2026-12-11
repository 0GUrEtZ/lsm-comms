import assert from "node:assert/strict";
import test from "node:test";
import {
  decryptSecret,
  encryptSecret,
  LSM_SIGNATURE_HEADER,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../src/crypto.js";
import {
  cleanMatchedUrl,
  extractUrlsFromText,
  parseMessageMarkdown,
  type MarkdownBlockNode,
  type MarkdownInlineNode,
} from "../src/markdown.js";
import {
  expandMeetingOccurrences,
  formatRecurrenceSummary,
  getIsoWeekday,
  normalizeTimezone,
  zonedPartsToUtcDate,
} from "../src/recurrence.js";
import {
  createMeetingSchema,
  createPollSchema,
  registerAgentSchema,
  registerSchema,
  semverStringSchema,
  sendMessageSchema,
  updateAiAgentConfigSchema,
  updateScheduledMessageSchema,
} from "../src/schemas.js";
import {
  applyGlossaryToTranscript,
  computeTextSimilarity,
  sanitizeTextForSpeech,
} from "../src/speech-text.js";
import {
  findTtsVoicePreset,
  getDefaultVoiceForEngine,
  inferTtsEngineFromVoice,
  TTS_VOICE_CATALOG,
} from "../src/tts-voices.js";
import { DEFAULT_WAKE_WORDS, detectWakeWord } from "../src/wake-word.js";

function collectInlineNodes(blocks: MarkdownBlockNode[]): MarkdownInlineNode[] {
  const out: MarkdownInlineNode[] = [];
  const walkInline = (nodes: MarkdownInlineNode[]) => {
    for (const node of nodes) {
      out.push(node);
      if ("children" in node && Array.isArray(node.children)) {
        walkInline(node.children);
      }
    }
  };
  for (const block of blocks) {
    if (block.type === "paragraph") {
      walkInline(block.children);
    } else if (block.type === "blockquote") {
      out.push(...collectInlineNodes(block.children));
    }
  }
  return out;
}

test("wake-word: exact, declensions, Latin, phonetic aliases, fuzzy match & Pushkin guard", () => {
  assert.ok(DEFAULT_WAKE_WORDS.includes("плюшкин"));

  // Exact Russian wake word with command
  const exact = detectWakeWord("Плюшкин, какая сейчас задача в спринте?");
  assert.equal(exact.matched, true);
  assert.equal(exact.matchedWord, "Плюшкин");
  assert.equal(exact.command, "какая сейчас задача в спринте?");
  assert.equal(exact.isBareWakeWord, false);

  // Bare wake word with polite prefix
  const bare = detectWakeWord("Привет, Плюшкин!");
  assert.equal(bare.matched, true);
  assert.equal(bare.isBareWakeWord, true);
  assert.equal(bare.command, "");

  // Command before wake word
  const leading = detectWakeWord("Проверь занятость команды на завтра, Плюшкин");
  assert.equal(leading.matched, true);
  assert.equal(leading.command, "Проверь занятость команды на завтра");
  assert.equal(leading.isBareWakeWord, false);

  // Declensions
  for (const phrase of [
    "Плюшкина спроси про статус релиза",
    "Плюшкину передай заметки со встречи",
    "Плюшкиным довольны коллеги",
    "Плюшке можно верить",
  ]) {
    const res = detectWakeWord(phrase);
    assert.equal(res.matched, true, `Expected match for declension phrase: ${phrase}`);
    assert.equal(res.isBareWakeWord, false);
  }

  // Latin variants
  const latin = detectWakeWord("Hey Plushkin, summarize the meeting");
  assert.equal(latin.matched, true);
  assert.equal(latin.matchedWord, "Plushkin");
  assert.equal(latin.command, "summarize the meeting");

  const latin2 = detectWakeWord("Plyushkin check calendar");
  assert.equal(latin2.matched, true);

  // Phonetic aliases
  const phonetic1 = detectWakeWord("пюшкин открой отчет");
  assert.equal(phonetic1.matched, true);
  assert.equal(phonetic1.command, "открой отчет");

  const phonetic2 = detectWakeWord("Клюшкин, создай опрос");
  assert.equal(phonetic2.matched, true);
  assert.equal(phonetic2.command, "создай опрос");

  // Fuzzy match (Levenshtein <= 1 on >= 6-char target)
  const fuzzy = detectWakeWord("Плюшкир, напомни повестку");
  assert.equal(fuzzy.matched, true);
  assert.equal(fuzzy.matchedWord, "Плюшкир");
  assert.equal(fuzzy.command, "напомни повестку");

  // Negative vocative guard against "Пушкин" in non-address context
  const pushkinNonVocative = detectWakeWord("Мы вчера читали стихи Пушкина в парке");
  assert.equal(pushkinNonVocative.matched, false);
  assert.equal(pushkinNonVocative.matchedWord, null);

  // Vocative "Пушкин" (polite prefix or comma/punctuation around) still matches as ASR slip
  const pushkinVocative = detectWakeWord("Привет, Пушкин, проверь статус");
  assert.equal(pushkinVocative.matched, true);

  // Empty / unrelated text
  assert.deepEqual(detectWakeWord("   "), {
    matched: false,
    matchedWord: null,
    command: "",
    isBareWakeWord: false,
  });
  assert.equal(detectWakeWord("Давайте обсудим квартальный бюджет").matched, false);
});

test("speech-text: sanitizeTextForSpeech strips noise, expands acronyms, applies glossary", () => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  const raw = [
    "# Итоги встречи 🚀",
    "> Важное решение по LSM.Comms и LiveKit",
    `- Проверить **Jira** и [документ в Confluence](https://wiki.example.com/page?id=1) (${uuid})`,
    "- Включить AI-ассистента https://meet.example.com/room/abc 🔥",
  ].join("\n");

  const spoken = sanitizeTextForSpeech(raw);
  assert.ok(!spoken.includes("#"));
  assert.ok(!spoken.includes("**"));
  assert.ok(!spoken.includes("https://"));
  assert.ok(!spoken.includes(uuid));
  assert.ok(!spoken.includes("🚀"));
  assert.ok(!spoken.includes("🔥"));
  assert.ok(spoken.includes("ЛСМ Комс"));
  assert.ok(spoken.includes("ЛайвКит"));
  assert.ok(spoken.includes("Джира"));
  assert.ok(spoken.includes("документ в Конфлюенс"));
  assert.ok(spoken.includes("ИИ"));

  // Standalone code block and standalone URL fallbacks
  assert.equal(sanitizeTextForSpeech("```ts\nconst x = 1;\n```"), "код отправил в чат,");
  assert.equal(
    sanitizeTextForSpeech("Вот пример ```ts\nconst x = 1;\n``` готов"),
    "Вот пример, код отправил в чат, готов",
  );
  assert.equal(sanitizeTextForSpeech("https://example.com/only-link"), "Ссылку отправил в чат.");
  assert.equal(sanitizeTextForSpeech("   "), "");

  // Custom glossary spokenForm (both overload argument orderings)
  const glossary = [
    { term: "Kubernetes", aliases: ["кубер", "k8s"], spokenForm: "Кубернетис" },
    { term: "Платформа", aliases: ["платформе"], spokenForm: "Платформа ЛСМ" },
  ];
  const withGlossaryA = sanitizeTextForSpeech("Деплой в k8s прошёл успешно.", glossary, 200);
  const withGlossaryB = sanitizeTextForSpeech("Деплой в кубер прошёл успешно.", 200, glossary);
  assert.equal(withGlossaryA, "Деплой в Кубернетис прошёл успешно.");
  assert.equal(withGlossaryB, "Деплой в Кубернетис прошёл успешно.");

  // Sentence/word boundary truncation
  const longText =
    "Первое предложение завершено здесь. Второе очень длинное предложение продолжается дальше и должно быть аккуратно отрезано.";
  const truncated = sanitizeTextForSpeech(longText, 55);
  assert.ok(truncated.length <= 55);
  assert.equal(truncated, "Первое предложение завершено здесь.");
});

test("speech-text: applyGlossaryToTranscript and computeTextSimilarity", () => {
  const glossary = [
    { term: "PostgreSQL", aliases: ["постгрес", "постгря"] },
    { term: "Гребёнка", aliases: ["гребенка тест"] },
  ];

  const corrected = applyGlossaryToTranscript(
    "Мы перенесли базу на постгрес и проверили гребёнка тест (не трогая постгресовый).",
    glossary,
  );
  assert.ok(corrected.includes("на PostgreSQL"));
  assert.ok(corrected.includes("проверили Гребёнка"));
  // Word boundary: partial prefix inside another word must NOT be replaced
  assert.ok(corrected.includes("постгресовый"));

  assert.equal(computeTextSimilarity("Ёжик бежал по лесу", "ежик по лесу"), 1);
  assert.equal(computeTextSimilarity("Привет коллеги", "совсем другие слова"), 0);
  assert.equal(computeTextSimilarity("", "текст"), 0);
  const partial = computeTextSimilarity("Привет команда начинаем созвон", "команда созвон лишнее");
  assert.ok(partial > 0.6 && partial < 0.7);
});

test("markdown: parseMessageMarkdown tokens & XSS resistance", () => {
  const msg = [
    "```ts",
    "const x = 1 < 2 && alert(1);",
    "```",
    "",
    "> Цитата *курсив* и **жирный**",
    "",
    "Привет @Плюшкин и @all! Напиши user@example.com про `inline_code` и ~~старое~~, snake_case_var https://example.com/docs_(v1).",
  ].join("\n");

  const ast = parseMessageMarkdown(msg);
  assert.equal(ast[0]?.type, "code_block");
  if (ast[0]?.type === "code_block") {
    assert.equal(ast[0].language, "ts");
    assert.equal(ast[0].code, "const x = 1 < 2 && alert(1);");
  }

  assert.equal(ast[1]?.type, "blockquote");
  assert.equal(ast[2]?.type, "paragraph");

  const inlines = collectInlineNodes(ast);
  assert.ok(inlines.some((n) => n.type === "italic" && n.children[0]?.type === "text" && n.children[0].text === "курсив"));
  assert.ok(inlines.some((n) => n.type === "bold" && n.children[0]?.type === "text" && n.children[0].text === "жирный"));
  assert.ok(inlines.some((n) => n.type === "code" && n.code === "inline_code"));
  assert.ok(inlines.some((n) => n.type === "strike"));
  assert.ok(inlines.some((n) => n.type === "mention" && n.target === "Плюшкин" && n.isAi === true));
  assert.ok(inlines.some((n) => n.type === "mention" && n.target === "all" && n.isAll === true));
  // Email must NOT produce a mention token
  assert.ok(!inlines.some((n) => n.type === "mention" && n.target === "example"));
  // snake_case must NOT produce italic tokens
  assert.ok(inlines.some((n) => n.type === "text" && n.text.includes("snake_case_var")));

  const linkNode = inlines.find((n) => n.type === "link");
  assert.deepEqual(linkNode, {
    type: "link",
    url: "https://example.com/docs_(v1)",
    label: "https://example.com/docs_(v1)",
  });

  assert.deepEqual(
    extractUrlsFromText("Check https://a.test/x, https://a.test/x! and http://b.test/y)."),
    ["https://a.test/x", "http://b.test/y"],
  );
  assert.equal(cleanMatchedUrl("javascript:alert(1)"), null);

  // XSS payloads must stay inert text / never emit dangerous links or HTML nodes
  const xssAst = parseMessageMarkdown(
    '<script>alert(1)</script> <img src=x onerror="alert(1)"> javascript:alert(1) [click](javascript:alert(1)) data:text/html,<script>alert(1)</script>',
  );
  const xssInlines = collectInlineNodes(xssAst);
  const links = xssInlines.filter((n) => n.type === "link");
  assert.equal(links.length, 0, "XSS schemes must never parse into link nodes");
  for (const node of xssInlines) {
    assert.equal(node.type, "text");
  }
});

test("recurrence: RRULE occurrence expansion, DST/timezone, overrides & summary", () => {
  // Invalid timezone falls back to UTC
  assert.equal(normalizeTimezone("Mars/Olympus"), "UTC");
  assert.equal(normalizeTimezone("Europe/Moscow"), "Europe/Moscow");

  const utcDate = zonedPartsToUtcDate(
    { year: 2026, month: 6, day: 15, hour: 12, minute: 30, second: 0 },
    "Europe/Moscow",
  );
  assert.equal(utcDate.toISOString(), "2026-06-15T09:30:00.000Z");

  // Daily with interval=2 and count=3
  const daily = expandMeetingOccurrences({
    meetingId: "m-daily",
    scheduledAt: "2026-05-01T09:00:00.000Z",
    createdAt: "2026-04-20T09:00:00.000Z",
    durationMinutes: 30,
    timezone: "UTC",
    recurrence: { frequency: "daily", interval: 2, endType: "count", count: 3 },
    rangeStart: new Date("2026-05-01T00:00:00.000Z"),
    rangeEnd: new Date("2026-05-15T00:00:00.000Z"),
  });
  assert.deepEqual(
    daily.map((o) => o.startAt),
    [
      "2026-05-01T09:00:00.000Z",
      "2026-05-03T09:00:00.000Z",
      "2026-05-05T09:00:00.000Z",
    ],
  );

  // Weekdays rule skips Saturday & Sunday (2026-05-01 is Friday)
  const weekdays = expandMeetingOccurrences({
    meetingId: "m-wd",
    scheduledAt: "2026-05-01T10:00:00.000Z",
    createdAt: "2026-04-20T10:00:00.000Z",
    durationMinutes: 45,
    timezone: "UTC",
    recurrence: { frequency: "weekdays", interval: 1, endType: "count", count: 4 },
    rangeStart: new Date("2026-05-01T00:00:00.000Z"),
    rangeEnd: new Date("2026-05-10T00:00:00.000Z"),
  });
  assert.equal(weekdays.length, 4);
  for (const occ of weekdays) {
    const d = new Date(occ.startAt);
    const iso = getIsoWeekday(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    assert.ok(iso >= 1 && iso <= 5, `Expected weekday, got ISO day ${iso}`);
  }

  // Monthly day clamping (Jan 31 -> Feb 28 -> Mar 31)
  const monthly = expandMeetingOccurrences({
    meetingId: "m-mon",
    scheduledAt: "2026-01-31T10:00:00.000Z",
    createdAt: "2026-01-01T10:00:00.000Z",
    durationMinutes: 60,
    timezone: "UTC",
    recurrence: { frequency: "monthly", interval: 1, endType: "count", count: 3 },
    rangeStart: new Date("2026-01-01T00:00:00.000Z"),
    rangeEnd: new Date("2026-04-05T00:00:00.000Z"),
  });
  assert.deepEqual(
    monthly.map((o) => o.startAt.slice(0, 10)),
    ["2026-01-31", "2026-02-28", "2026-03-31"],
  );

  // Weekly byWeekday with cancelled & modified overrides
  const weeklyWithOverrides = expandMeetingOccurrences({
    meetingId: "m-wk",
    scheduledAt: "2026-05-04T08:00:00.000Z", // Monday
    createdAt: "2026-05-01T08:00:00.000Z",
    durationMinutes: 30,
    timezone: "UTC",
    recurrence: {
      frequency: "weekly",
      interval: 1,
      byWeekday: [1, 3], // Mon, Wed
      endType: "until",
      until: "2026-05-12T00:00:00.000Z",
    },
    overrides: [
      {
        id: "ov-cancel",
        callSessionId: "m-wk",
        originalStartAt: "2026-05-06T08:00:00.000Z",
        occurrenceIndex: 1,
        isCancelled: true,
        overrideStartAt: null,
        overrideDurationMinutes: null,
        overrideTitle: null,
        overrideDescription: null,
      },
      {
        id: "ov-move",
        callSessionId: "m-wk",
        originalStartAt: "2026-05-11T08:00:00.000Z",
        occurrenceIndex: 2,
        isCancelled: false,
        overrideStartAt: "2026-05-11T14:00:00.000Z",
        overrideDurationMinutes: 90,
        overrideTitle: "Перенесённый стендап",
        overrideDescription: null,
      },
    ],
    rangeStart: new Date("2026-05-04T00:00:00.000Z"),
    rangeEnd: new Date("2026-05-15T00:00:00.000Z"),
  });
  assert.equal(weeklyWithOverrides.length, 2);
  assert.equal(weeklyWithOverrides[0]?.startAt, "2026-05-04T08:00:00.000Z");
  assert.equal(weeklyWithOverrides[1]?.isModifiedOccurrence, true);
  assert.equal(weeklyWithOverrides[1]?.startAt, "2026-05-11T14:00:00.000Z");
  assert.equal(weeklyWithOverrides[1]?.overrideTitle, "Перенесённый стендап");

  assert.equal(formatRecurrenceSummary(null), "Без повторения");
  assert.equal(
    formatRecurrenceSummary({ frequency: "weekly", interval: 1, byWeekday: [1, 5], endType: "count", count: 5 }),
    "Еженедельно (Пн, Пт), 5 раз(а)",
  );
});

test("crypto: HMAC webhook sign/verify and AES-256-GCM secret roundtrip & tamper detection", () => {
  assert.equal(LSM_SIGNATURE_HEADER, "x-lsm-signature");

  const secret = "super-webhook-secret-123456";
  const body = JSON.stringify({ event: "agent.session.requested", sessionId: "abc" });
  const sig = signWebhookPayload(body, secret);

  assert.ok(sig.startsWith("sha256="));
  assert.equal(verifyWebhookSignature(body, secret, sig), true);
  assert.equal(verifyWebhookSignature(`${body} `, secret, sig), false);
  assert.equal(verifyWebhookSignature(body, "wrong-secret", sig), false);
  assert.equal(verifyWebhookSignature(body, secret, undefined), false);
  assert.equal(verifyWebhookSignature(body, secret, sig.replace("sha256=", "")), false);
  assert.equal(verifyWebhookSignature(body, secret, "sha256=deadbeef"), false);

  const master = "master-encryption-key-min-32-chars";
  const plaintext = "sk-test-token-пример-юникода-🔐";
  const enc1 = encryptSecret(plaintext, master);
  const enc2 = encryptSecret(plaintext, master);
  assert.notEqual(enc1, enc2, "Random IV must produce unique ciphertexts");
  assert.equal(decryptSecret(enc1, master), plaintext);
  assert.equal(decryptSecret(enc2, master), plaintext);

  // Wrong key fails
  assert.throws(() => decryptSecret(enc1, "different-master-key"));

  // Tampered auth tag fails
  const parsed = JSON.parse(enc1) as { v: number; iv: string; tag: string; data: string };
  const tamperedTagBuf = Buffer.from(parsed.tag, "base64");
  tamperedTagBuf[0] = (tamperedTagBuf[0]! ^ 0xff) & 0xff;
  const tamperedTagPayload = JSON.stringify({ ...parsed, tag: tamperedTagBuf.toString("base64") });
  assert.throws(() => decryptSecret(tamperedTagPayload, master));

  // Tampered ciphertext fails
  const tamperedDataBuf = Buffer.from(parsed.data, "base64");
  tamperedDataBuf[0] = (tamperedDataBuf[0]! ^ 0xff) & 0xff;
  const tamperedDataPayload = JSON.stringify({ ...parsed, data: tamperedDataBuf.toString("base64") });
  assert.throws(() => decryptSecret(tamperedDataPayload, master));

  // Invalid format fails
  assert.throws(() => decryptSecret(JSON.stringify({ ...parsed, v: 2 }), master));
});

test("tts-voices & schemas: voice catalog inference and Zod validation", () => {
  assert.ok(TTS_VOICE_CATALOG.length >= 10);
  assert.equal(findTtsVoicePreset("RU_M5")?.engine, "teratts_v2");
  assert.equal(findTtsVoicePreset("unknown_voice"), undefined);

  assert.equal(inferTtsEngineFromVoice("ru_m5"), "teratts_v2");
  assert.equal(inferTtsEngineFromVoice("ru_f9"), "teratts_v2");
  assert.equal(inferTtsEngineFromVoice("xenia"), "silero_v5");
  assert.equal(inferTtsEngineFromVoice("ru_RU-custom-medium.onnx"), "piper");
  assert.equal(inferTtsEngineFromVoice("en-US-AriaNeural"), "edge_neural");
  assert.equal(inferTtsEngineFromVoice(""), null);
  assert.equal(inferTtsEngineFromVoice("custom-unknown"), null);

  assert.equal(getDefaultVoiceForEngine("auto"), "ru_m5");
  assert.equal(getDefaultVoiceForEngine("teratts_v2"), "ru_m5");
  assert.equal(getDefaultVoiceForEngine("silero_v5"), "eugene");
  assert.equal(getDefaultVoiceForEngine("piper"), "ru_RU-dmitri-medium");
  assert.equal(getDefaultVoiceForEngine("edge_neural"), "ru-RU-DmitryNeural");

  // Zod schemas
  assert.equal(
    registerSchema.safeParse({ email: "user@lsm.local", password: "Password123", displayName: "Иван" }).success,
    true,
  );
  assert.equal(
    registerSchema.safeParse({ email: "bad-email", password: "123", displayName: "А" }).success,
    false,
  );

  const parsedMeeting = createMeetingSchema.parse({ title: "Синк команды" });
  assert.equal(parsedMeeting.durationMinutes, 60);
  assert.equal(parsedMeeting.timezone, "UTC");
  assert.equal(parsedMeeting.allowExternalGuests, true);

  assert.equal(sendMessageSchema.safeParse({ content: "Привет!" }).success, true);
  assert.equal(sendMessageSchema.safeParse({ content: "   " }).success, false);

  assert.equal(updateScheduledMessageSchema.safeParse({}).success, false);
  assert.equal(updateScheduledMessageSchema.safeParse({ content: "Обновлено" }).success, true);

  assert.equal(
    createPollSchema.safeParse({ question: "Когда созвон?", options: ["10:00", "12:00"] }).success,
    true,
  );
  assert.equal(createPollSchema.safeParse({ question: "Когда?", options: ["Один"] }).success, false);

  assert.equal(semverStringSchema.safeParse("1.2.3").success, true);
  assert.equal(semverStringSchema.safeParse("1.2.3-beta.1").success, true);
  assert.equal(semverStringSchema.safeParse("1.2").success, false);

  assert.equal(
    registerAgentSchema.safeParse({
      slug: "plushkin-1",
      displayName: "Плюшкин",
      webhookUrl: "https://agent.local/webhook",
      webhookSecret: "secret-at-least-16",
      capabilities: ["voice_listen", "voice_speak"],
    }).success,
    true,
  );

  assert.equal(
    updateAiAgentConfigSchema.safeParse({
      wakeWords: ["Плюшкин"],
      llmTemperature: 0.3,
      ttsSpeed: 1.1,
    }).success,
    true,
  );
  assert.equal(updateAiAgentConfigSchema.safeParse({ ttsSpeed: 5.0 }).success, false);
});
