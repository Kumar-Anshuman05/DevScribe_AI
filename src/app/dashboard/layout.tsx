import { Navigation, type NavbarUser } from "@/components/layout/Navbar";
import { createClient } from "@/lib/supabase/server";
import prisma from "@/lib/prisma";
import {
  extractSupabaseDisplayName,
  getUserInitials,
  resolveFallbackDisplayName,
  syncAuthenticatedUserRecord,
} from "@/lib/profile/profileService";
import { redirect } from "next/navigation";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Enforce server-side authentication at the layout layer
  if (!user) {
    redirect("/login");
  }

  let savedName = extractSupabaseDisplayName(user);
  let resolvedEmail = user.email || "";

  try {
    const synced = await syncAuthenticatedUserRecord(user, prisma);
    savedName = synced.name ?? savedName;
    resolvedEmail = synced.email || resolvedEmail;
  } catch (err) {
    console.warn("Failed to sync user profile in dashboard layout:", err);
  }

  const navUser: NavbarUser = {
    displayName: resolveFallbackDisplayName(savedName, resolvedEmail),
    email: resolvedEmail,
    initials: getUserInitials(savedName, resolvedEmail),
  };

  return (
    <div className="min-h-screen bg-background">
      <Navigation user={navUser} />
      <main className="container mx-auto px-4 py-8 max-w-6xl">{children}</main>
    </div>
  );
}
