import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { resolveUserAuth } from "@/lib/auth/resolveAuth";
import { ApiError } from "@/lib/api/error";

export const dynamic = "force-dynamic";

const jobIdSchema = z.string().uuid();

/**
 * GET /api/v1/jobs/[id] — Poll Live Job Telemetry & Execution Events
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const requestId = req.headers.get("x-request-id") || `req_${crypto.randomBytes(4).toString("hex")}`;
  const startedAt = Date.now();
  let resolvedId: string | null = null;

  try {
    const auth = await resolveUserAuth(req, "generate:read");
    const { id } = await params;
    resolvedId = id;

    if (!jobIdSchema.safeParse(id).success) {
      console.warn(
        `[Jobs API GET] ${JSON.stringify({
          requestId,
          jobId: id,
          found: false,
          httpStatus: 400,
          elapsedMs: Date.now() - startedAt,
        })}`
      );
      return NextResponse.json(
        {
          success: false,
          error: {
            code: "INVALID_JOB_ID",
            message: "Invalid job identifier. Expected a valid UUID.",
          },
        },
        { status: 400 }
      );
    }

    const job = await prisma.generationJob.findUnique({
      where: { id },
      include: {
        article: {
          select: {
            id: true,
            title: true,
            slug: true,
            qualityScore: true,
            wordCount: true,
            readingTimeMinutes: true,
          },
        },
        events: {
          orderBy: { createdAt: "desc" },
          take: 50,
        },
      },
    });

    if (!job) {
      console.warn(
        `[Jobs API GET] ${JSON.stringify({
          requestId,
          jobId: id,
          found: false,
          httpStatus: 404,
          elapsedMs: Date.now() - startedAt,
        })}`
      );
      return NextResponse.json(
        { success: false, error: { code: "NOT_FOUND", message: `Job ${id} not found.` } },
        { status: 404 }
      );
    }

    // Tenant isolation check
    if (job.userId !== auth.userId) {
      console.warn(
        `[Jobs API GET] ${JSON.stringify({
          requestId,
          jobId: id,
          found: true,
          httpStatus: 403,
          elapsedMs: Date.now() - startedAt,
        })}`
      );
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN", message: "Access to this resource is prohibited." } },
        { status: 403 }
      );
    }

    console.log(
      `[Jobs API GET] ${JSON.stringify({
        requestId,
        jobId: job.id,
        found: true,
        jobStatus: job.status,
        httpStatus: 200,
        elapsedMs: Date.now() - startedAt,
      })}`
    );

    return NextResponse.json({
      success: true,
      data: {
        id: job.id,
        threadId: job.threadId,
        topic: job.topic,
        contentType: job.contentType,
        targetAudience: job.targetAudience,
        tone: job.tone,
        targetWordCount: job.targetWordCount,
        primaryLanguage: job.primaryLanguage,
        frameworks: job.frameworks,
        status: job.status,
        progress: job.progress,
        revisionCount: job.revisionCount,
        errorMessage: job.errorMessage,
        startedAt: job.startedAt?.toISOString() || null,
        completedAt: job.completedAt?.toISOString() || null,
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt?.toISOString?.() || job.createdAt.toISOString(),
        article: job.article,
        events: job.events,
      },
    });
  } catch (err: any) {
    if (err instanceof ApiError) {
      console.warn(
        `[Jobs API GET] ${JSON.stringify({
          requestId,
          jobId: resolvedId,
          httpStatus: err.statusCode,
          errorCode: err.errorCode,
          elapsedMs: Date.now() - startedAt,
        })}`
      );
      return NextResponse.json(
        { success: false, error: { code: err.errorCode, message: err.message } },
        { status: err.statusCode }
      );
    }
    console.error(
      `[Jobs API GET Error] ${JSON.stringify({
        requestId,
        jobId: resolvedId,
        httpStatus: 500,
        elapsedMs: Date.now() - startedAt,
      })}`
    );
    return NextResponse.json(
      { success: false, error: { code: "INTERNAL_ERROR", message: err.message } },
      { status: 500 }
    );
  }
}
