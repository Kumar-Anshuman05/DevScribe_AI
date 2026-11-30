export const PRIMARY_LANGUAGE_OPTIONS = [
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
] as const;

export type PrimaryLanguageOption = (typeof PRIMARY_LANGUAGE_OPTIONS)[number];

export const PRIMARY_LANGUAGE_PLACEHOLDER = "Select a programming language";
export const FRAMEWORKS_PLACEHOLDER = "e.g. Next.js, Prisma, Tailwind CSS";

export interface GenerationFormValues {
  topic: string;
  contentType: "BLOG" | "TUTORIAL";
  targetAudience: string;
  tone: "DIDACTIC" | "CONVERSATIONAL" | "ENTERPRISE_ARCHITECTURAL";
  targetWordCount: number;
  primaryLanguage: string;
  frameworksInput: string;
  additionalGuidelines: string;
}

export interface GenerationJobRequestPayload {
  topic: string;
  contentType: "BLOG" | "TUTORIAL";
  targetAudience: string;
  tone: "DIDACTIC" | "CONVERSATIONAL" | "ENTERPRISE_ARCHITECTURAL";
  targetWordCount: number;
  primaryLanguage?: string;
  frameworks: string[];
  additionalGuidelines?: string;
}

export function validateGenerationFormInput(values: GenerationFormValues): string | null {
  if (!values.topic.trim() || values.topic.trim().length < 3) {
    return "Please specify a technical topic (at least 3 characters).";
  }

  if (
    values.primaryLanguage &&
    !(PRIMARY_LANGUAGE_OPTIONS as readonly string[]).includes(values.primaryLanguage)
  ) {
    return "Please select a valid programming language from the list.";
  }

  return null;
}

export function parseFrameworksInput(frameworksInput: string): string[] {
  return frameworksInput
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
}

export function buildGenerationJobPayload(
  values: GenerationFormValues
): GenerationJobRequestPayload {
  const trimmedLanguage = values.primaryLanguage.trim();

  return {
    topic: values.topic,
    contentType: values.contentType,
    targetAudience: values.targetAudience,
    tone: values.tone,
    targetWordCount: Number(values.targetWordCount),
    primaryLanguage: trimmedLanguage || undefined,
    frameworks: parseFrameworksInput(values.frameworksInput),
    additionalGuidelines: values.additionalGuidelines || undefined,
  };
}
