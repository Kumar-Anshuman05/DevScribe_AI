import { z } from "zod";
import prisma from "@/lib/prisma";

export const PROCESSING_JOB_STATUSES = [
  "QUEUED",
  "RESEARCHING",
  "PLANNING",
  "WRITING",
  "VALIDATING_CODE",
  "REVIEWING",
] as const;

export const COMPLETED_JOB_STATUSES = [
  "COMPLETED",
  "COMPLETED_WITH_WARNINGS",
] as const;

export const updateProfileSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Display name must be at least 2 characters.")
    .max(80, "Display name must be 80 characters or fewer."),
});

export interface AuthUserIdentity {
  id: string;
  email?: string | null;
  created_at?: string | null;
  user_metadata?: Record<string, unknown> | null;
}

export interface ProfileStats {
  totalJobs: number;
  completedJobs: number;
  processingJobs: number;
}

export interface PublicUserProfile {
  name: string;
  displayName: string;
  email: string;
  initials: string;
  createdAt: string;
  stats: ProfileStats;
}

export interface ProfileDbDeps {
  user: {
    findUnique: typeof prisma.user.findUnique;
    create: typeof prisma.user.create;
    update: typeof prisma.user.update;
  };
  generationJob: {
    count: typeof prisma.generationJob.count;
  };
}

export function extractSupabaseDisplayName(authUser: {
  user_metadata?: Record<string, unknown> | null;
}): string | null {
  const meta = authUser.user_metadata;
  if (!meta) return null;
  const raw = meta.full_name ?? meta.name;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 80) : null;
}

export function resolveFallbackDisplayName(
  name?: string | null,
  email?: string | null
): string {
  const trimmedName = name?.trim();
  if (trimmedName) return trimmedName;
  const localPart = (email || "").split("@")[0]?.trim();
  return localPart || "Developer";
}

export function getUserInitials(
  name?: string | null,
  email?: string | null
): string {
  const trimmed = name?.trim();
  if (trimmed) {
    const parts = trimmed.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
    }
    return trimmed.slice(0, 2).toUpperCase();
  }
  const emailLocal = (email || "").trim().split("@")[0];
  if (emailLocal) {
    return emailLocal.slice(0, 2).toUpperCase();
  }
  return "DA";
}

/**
 * Ensures the authenticated user exists in Prisma `users` without clobbering
 * an existing display name saved via profile settings.
 */
export async function syncAuthenticatedUserRecord(
  authUser: AuthUserIdentity,
  db: Pick<ProfileDbDeps, "user"> = prisma
): Promise<{ email: string; name: string | null; createdAt: Date }> {
  const email = (authUser.email || "").trim();
  const metadataName = extractSupabaseDisplayName(authUser);

  const existing = await db.user.findUnique({
    where: { id: authUser.id },
  });

  if (!existing) {
    return db.user.create({
      data: {
        id: authUser.id,
        email,
        name: metadataName,
      },
    });
  }

  const nextName = existing.name?.trim() ? existing.name : metadataName;
  const emailChanged = Boolean(email && existing.email !== email);
  const nameBackfilled = Boolean(!existing.name?.trim() && nextName);

  if (emailChanged || nameBackfilled) {
    return db.user.update({
      where: { id: authUser.id },
      data: {
        ...(emailChanged ? { email } : {}),
        ...(nameBackfilled ? { name: nextName } : {}),
      },
    });
  }

  return existing;
}

export async function getUserScopedJobStats(
  userId: string,
  db: Pick<ProfileDbDeps, "generationJob"> = prisma
): Promise<ProfileStats> {
  const [totalJobs, completedJobs, processingJobs] = await Promise.all([
    db.generationJob.count({
      where: { userId },
    }),
    db.generationJob.count({
      where: {
        userId,
        status: { in: [...COMPLETED_JOB_STATUSES] },
      },
    }),
    db.generationJob.count({
      where: {
        userId,
        status: { in: [...PROCESSING_JOB_STATUSES] },
      },
    }),
  ]);

  return {
    totalJobs,
    completedJobs,
    processingJobs,
  };
}

export function buildPublicProfileDto(params: {
  email: string;
  name: string | null;
  createdAt: Date | string;
  stats: ProfileStats;
}): PublicUserProfile {
  const savedName = params.name?.trim() || "";
  const displayName = resolveFallbackDisplayName(savedName, params.email);
  const createdIso =
    params.createdAt instanceof Date
      ? params.createdAt.toISOString()
      : new Date(params.createdAt).toISOString();

  return {
    name: savedName,
    displayName,
    email: params.email,
    initials: getUserInitials(savedName, params.email),
    createdAt: createdIso,
    stats: params.stats,
  };
}

export async function getAuthenticatedProfile(
  authUser: AuthUserIdentity,
  db: ProfileDbDeps = prisma
): Promise<PublicUserProfile> {
  const synced = await syncAuthenticatedUserRecord(authUser, db);
  const stats = await getUserScopedJobStats(authUser.id, db);
  const createdAt = authUser.created_at || synced.createdAt;

  return buildPublicProfileDto({
    email: synced.email || authUser.email || "",
    name: synced.name,
    createdAt,
    stats,
  });
}

export async function updateAuthenticatedProfileName(options: {
  authUser: AuthUserIdentity;
  rawBody: unknown;
  db?: ProfileDbDeps;
  updateAuthMetadata?: (name: string) => Promise<void>;
}): Promise<PublicUserProfile> {
  const parsed = updateProfileSchema.safeParse(options.rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message || "Invalid display name.";
    throw new ProfileValidationError(firstIssue);
  }

  const db = options.db ?? prisma;
  const nextName = parsed.data.name;

  await syncAuthenticatedUserRecord(options.authUser, db);

  const updated = await db.user.update({
    where: { id: options.authUser.id },
    data: { name: nextName },
  });

  if (options.updateAuthMetadata) {
    try {
      await options.updateAuthMetadata(nextName);
    } catch {
      // Non-fatal if auth metadata sync is temporarily unavailable
    }
  }

  const stats = await getUserScopedJobStats(options.authUser.id, db);
  const createdAt = options.authUser.created_at || updated.createdAt;

  return buildPublicProfileDto({
    email: updated.email || options.authUser.email || "",
    name: updated.name,
    createdAt,
    stats,
  });
}

export class ProfileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileValidationError";
  }
}
