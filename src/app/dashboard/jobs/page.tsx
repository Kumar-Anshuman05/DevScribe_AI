import Link from "next/link";
import { redirect } from "next/navigation";
import prisma from "@/lib/prisma";
import { createClient } from "@/lib/supabase/server";
import { PROCESSING_JOB_STATUSES } from "@/lib/profile/profileService";
import { Card, Badge, Button } from "@/components/ui";
import {
  Sparkles,
  CheckCircle2,
  Clock,
  AlertCircle,
  ArrowRight,
  BookOpen,
  History,
  Activity,
} from "lucide-react";

export const dynamic = "force-dynamic";

type FilterKey = "all" | "processing" | "completed" | "failed";

const FILTER_OPTIONS: Array<{ key: FilterKey; label: string }> = [
  { key: "all", label: "All Jobs" },
  { key: "processing", label: "Processing" },
  { key: "completed", label: "Completed" },
  { key: "failed", label: "Failed" },
];

export default async function JobHistoryPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  const resolvedParams = await searchParams;
  const rawFilter = resolvedParams?.status;
  const activeFilter: FilterKey =
    rawFilter === "processing" || rawFilter === "completed" || rawFilter === "failed"
      ? rawFilter
      : "all";

  const statusWhere =
    activeFilter === "processing"
      ? { in: [...PROCESSING_JOB_STATUSES] }
      : activeFilter === "completed"
      ? { in: ["COMPLETED", "COMPLETED_WITH_WARNINGS"] }
      : activeFilter === "failed"
      ? "FAILED"
      : undefined;

  let jobs: any[] = [];
  try {
    jobs = await prisma.generationJob.findMany({
      where: {
        userId: user.id,
        ...(statusWhere ? { status: statusWhere as any } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: {
        article: {
          select: { id: true, title: true, slug: true, qualityScore: true, wordCount: true },
        },
      },
    });
  } catch (err) {
    console.warn("Prisma error loading job history:", err);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border pb-6">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Job History</h1>
          <p className="text-muted-foreground text-sm mt-1">
            Inspect submitted background jobs, track live multi-agent progress, and reopen generated articles.
          </p>
        </div>
        <Link href="/dashboard/generate">
          <Button size="sm" className="gap-2">
            <Sparkles className="h-4 w-4" />
            New Generation Job
          </Button>
        </Link>
      </div>

      <Card className="p-4 bg-card/60 border-primary/20 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground leading-relaxed">
          Generation executes asynchronously via Inngest and persists state in PostgreSQL. Closing your
          browser or signing out never cancels an active job.
        </p>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {FILTER_OPTIONS.map((opt) => (
            <Link key={opt.key} href={opt.key === "all" ? "/dashboard/jobs" : `/dashboard/jobs?status=${opt.key}`}>
              <Button
                size="sm"
                variant={activeFilter === opt.key ? "primary" : "outline"}
                className="h-7 px-2.5 text-xs"
              >
                {opt.label}
              </Button>
            </Link>
          ))}
        </div>
      </Card>

      {jobs.length === 0 ? (
        <Card className="p-12 text-center max-w-lg mx-auto">
          <History className="h-10 w-10 text-muted-foreground mx-auto mb-3" />
          <h3 className="text-base font-semibold">
            {activeFilter === "all" ? "No Generation Jobs Yet" : `No ${activeFilter} jobs found`}
          </h3>
          <p className="text-xs text-muted-foreground mt-1 mb-4">
            {activeFilter === "all"
              ? "Launch your first article generation job from the Generation Studio."
              : "Try switching filters or launching a new article generation request."}
          </p>
          <div className="flex items-center justify-center gap-2">
            {activeFilter !== "all" && (
              <Link href="/dashboard/jobs">
                <Button size="sm" variant="outline">
                  Show All Jobs
                </Button>
              </Link>
            )}
            <Link href="/dashboard/generate">
              <Button size="sm">Launch Generation Studio</Button>
            </Link>
          </div>
        </Card>
      ) : (
        <div className="grid gap-3">
          {jobs.map((job) => {
            const isProcessing = PROCESSING_JOB_STATUSES.includes(job.status);
            const progressPct = Math.max(0, Math.min(100, job.progress ?? 0));
            const articleHref = job.article
              ? `/dashboard/articles/${job.article.slug || job.article.id}`
              : null;

            return (
              <Card key={job.id} className="p-4 hover:border-primary/40 transition-all">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/dashboard/jobs/${job.id}`}
                        className="font-semibold text-sm hover:text-primary transition-colors"
                      >
                        {job.topic}
                      </Link>
                      <Badge variant="outline" className="text-[10px] py-0">
                        {job.contentType}
                      </Badge>
                      {job.primaryLanguage && (
                        <Badge variant="default" className="text-[10px] py-0">
                          {job.primaryLanguage}
                        </Badge>
                      )}
                    </div>

                    <div className="text-xs text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>Submitted: {new Date(job.createdAt).toLocaleString()}</span>
                      <span>•</span>
                      <span>Progress: {progressPct}%</span>
                      <span>•</span>
                      <span>Audience: {job.targetAudience}</span>
                      {job.article?.wordCount && (
                        <>
                          <span>•</span>
                          <span>{job.article.wordCount} words generated</span>
                        </>
                      )}
                    </div>

                    {job.status === "FAILED" && job.errorMessage && (
                      <p className="text-xs text-destructive line-clamp-1 font-mono pt-0.5">
                        {job.errorMessage}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                    {job.status === "COMPLETED" && (
                      <Badge variant="success" className="gap-1">
                        <CheckCircle2 className="h-3 w-3" />
                        Completed ({job.article?.qualityScore ?? 85}/100)
                      </Badge>
                    )}
                    {job.status === "COMPLETED_WITH_WARNINGS" && (
                      <Badge variant="warning" className="gap-1">
                        <AlertCircle className="h-3 w-3" />
                        Completed w/ Warnings
                      </Badge>
                    )}
                    {job.status === "QUEUED" && (
                      <Badge variant="outline" className="gap-1">
                        <Clock className="h-3 w-3" />
                        Queued ({progressPct}%)
                      </Badge>
                    )}
                    {job.status === "FAILED" && (
                      <Badge variant="destructive" className="gap-1">
                        <AlertCircle className="h-3 w-3" />
                        Failed ({progressPct}%)
                      </Badge>
                    )}
                    {isProcessing && job.status !== "QUEUED" && (
                      <Badge variant="default" className="gap-1 animate-pulse">
                        <Activity className="h-3 w-3" />
                        {job.status} ({progressPct}%)
                      </Badge>
                    )}

                    {articleHref && job.status !== "FAILED" && (
                      <Link href={articleHref}>
                        <Button size="sm" variant="secondary" className="gap-1.5 h-8 text-xs">
                          <BookOpen className="h-3.5 w-3.5" />
                          Open Article
                        </Button>
                      </Link>
                    )}

                    <Link href={`/dashboard/jobs/${job.id}`}>
                      <Button size="sm" variant="outline" className="gap-1 h-8 text-xs">
                        {isProcessing ? "Track Progress" : "Telemetry"}
                        <ArrowRight className="h-3 w-3" />
                      </Button>
                    </Link>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
