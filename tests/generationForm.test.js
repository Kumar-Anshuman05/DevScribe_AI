const test = require("node:test");
const assert = require("node:assert");

let PRIMARY_LANGUAGE_OPTIONS;
let PRIMARY_LANGUAGE_PLACEHOLDER;
let FRAMEWORKS_PLACEHOLDER;
let validateGenerationFormInput;
let buildGenerationJobPayload;

test.before(async () => {
  const mod = await import("@/lib/forms/generationForm");
  PRIMARY_LANGUAGE_OPTIONS = mod.PRIMARY_LANGUAGE_OPTIONS;
  PRIMARY_LANGUAGE_PLACEHOLDER = mod.PRIMARY_LANGUAGE_PLACEHOLDER;
  FRAMEWORKS_PLACEHOLDER = mod.FRAMEWORKS_PLACEHOLDER;
  validateGenerationFormInput = mod.validateGenerationFormInput;
  buildGenerationJobPayload = mod.buildGenerationJobPayload;
});

test("Generation Form: Exposes all required primary programming language options and placeholder", () => {
  assert.strictEqual(PRIMARY_LANGUAGE_PLACEHOLDER, "Select a programming language");
  assert.deepStrictEqual(PRIMARY_LANGUAGE_OPTIONS, [
    "Python",
    "JavaScript",
    "TypeScript",
    "Java",
    "C",
    "C++",
    "C#",
    "Go",
    "Rust",
    "PHP",
    "Ruby",
    "Kotlin",
    "Swift",
    "SQL",
    "HTML/CSS",
    "Other / Not Applicable",
  ]);
  assert.strictEqual(FRAMEWORKS_PLACEHOLDER, "e.g. Next.js, Prisma, Tailwind CSS");
});

test("Generation Form: Validates topic and primary language dropdown values", () => {
  const missingTopic = validateGenerationFormInput({
    topic: "  ",
    contentType: "TUTORIAL",
    targetAudience: "Intermediate",
    tone: "DIDACTIC",
    targetWordCount: 2500,
    primaryLanguage: "TypeScript",
    frameworksInput: "",
    additionalGuidelines: "",
  });
  assert.ok(missingTopic);

  const invalidLanguage = validateGenerationFormInput({
    topic: "PostgreSQL MVCC Locking",
    contentType: "TUTORIAL",
    targetAudience: "Intermediate",
    tone: "DIDACTIC",
    targetWordCount: 2500,
    primaryLanguage: "COBOL",
    frameworksInput: "",
    additionalGuidelines: "",
  });
  assert.ok(invalidLanguage);

  const validUnselectedLanguage = validateGenerationFormInput({
    topic: "PostgreSQL MVCC Locking",
    contentType: "TUTORIAL",
    targetAudience: "Intermediate",
    tone: "DIDACTIC",
    targetWordCount: 2500,
    primaryLanguage: "",
    frameworksInput: "",
    additionalGuidelines: "",
  });
  assert.strictEqual(validUnselectedLanguage, null);

  const validSelectedLanguage = validateGenerationFormInput({
    topic: "PostgreSQL MVCC Locking",
    contentType: "TUTORIAL",
    targetAudience: "Intermediate",
    tone: "DIDACTIC",
    targetWordCount: 2500,
    primaryLanguage: "Python",
    frameworksInput: "",
    additionalGuidelines: "",
  });
  assert.strictEqual(validSelectedLanguage, null);
});

test("Generation Form: Untouched frameworks field submits empty array and does not inject placeholder", () => {
  const payload = buildGenerationJobPayload({
    topic: "AsyncIO Concurrency in Python",
    contentType: "TUTORIAL",
    targetAudience: "Intermediate",
    tone: "DIDACTIC",
    targetWordCount: 2500,
    primaryLanguage: "Python",
    frameworksInput: "",
    additionalGuidelines: "",
  });

  assert.strictEqual(payload.primaryLanguage, "Python");
  assert.deepStrictEqual(payload.frameworks, []);
  assert.strictEqual(payload.additionalGuidelines, undefined);
});

test("Generation Form: Parses comma-separated frameworks and omits unselected primary language cleanly", () => {
  const payload = buildGenerationJobPayload({
    topic: "API Gateway Patterns",
    contentType: "BLOG",
    targetAudience: "Advanced",
    tone: "ENTERPRISE_ARCHITECTURAL",
    targetWordCount: 2000,
    primaryLanguage: "",
    frameworksInput: " Next.js, Prisma , , Tailwind CSS ",
    additionalGuidelines: "Focus on latency budgets",
  });

  assert.strictEqual(payload.primaryLanguage, undefined);
  assert.deepStrictEqual(payload.frameworks, ["Next.js", "Prisma", "Tailwind CSS"]);
  assert.strictEqual(payload.additionalGuidelines, "Focus on latency budgets");
});
