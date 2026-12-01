import { Card } from "@/components/ui";

export default function DashboardLoading() {
  return (
    <div className="space-y-6 animate-pulse">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border pb-6">
        <div className="space-y-2">
          <div className="h-7 w-56 rounded bg-secondary" />
          <div className="h-4 w-80 max-w-full rounded bg-secondary/70" />
        </div>
        <div className="h-10 w-40 rounded-md bg-secondary" />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {[0, 1, 2, 3].map((i) => (
          <Card key={i} className="p-4 space-y-2">
            <div className="h-3 w-28 rounded bg-secondary" />
            <div className="h-7 w-16 rounded bg-secondary/80" />
          </Card>
        ))}
      </div>

      <div className="space-y-3">
        {[0, 1, 2].map((i) => (
          <Card key={i} className="p-4 flex items-center justify-between gap-4">
            <div className="space-y-2 flex-1">
              <div className="h-4 w-64 max-w-full rounded bg-secondary" />
              <div className="h-3 w-48 max-w-full rounded bg-secondary/70" />
            </div>
            <div className="h-8 w-24 rounded-md bg-secondary" />
          </Card>
        ))}
      </div>
    </div>
  );
}
