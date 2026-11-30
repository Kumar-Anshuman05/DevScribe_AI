import crypto from "crypto";
import { inngest } from "../client";
import { processPendingInngestEvents } from "@/lib/outbox/inngestDispatcher";
import { processPendingWebhookDeliveries } from "@/lib/webhooks/dispatcher";

/**
 * Vercel-compatible periodic recovery function executed via Inngest Cloud Cron.
 * Reclaims expired PROCESSING outbox leases and retries eligible PENDING events
 * without requiring an always-running worker process or Vercel Pro cron frequencies.
 */
export const recoverOutboxEvents = inngest.createFunction(
  {
    id: "recover-outbox-events",
    name: "Recover Pending & Expired Outbox Events",
    concurrency: {
      limit: 1,
    },
    retries: 1,
  },
  { cron: "*/2 * * * *" },
  async ({ step }) => {
    const jobEventsDispatched = await step.run("recover-job-created-outbox", async () => {
      return processPendingInngestEvents(`inngest-cron-${crypto.randomUUID()}`);
    });

    const webhookDeliveriesProcessed = await step.run("recover-webhook-outbox", async () => {
      return processPendingWebhookDeliveries(`inngest-webhook-cron-${crypto.randomUUID()}`);
    });

    return {
      jobEventsDispatched,
      webhookDeliveriesProcessed,
    };
  }
);
