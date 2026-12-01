import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import {
  buildPublicProfileDto,
  extractSupabaseDisplayName,
  getAuthenticatedProfile,
  type PublicUserProfile,
} from "@/lib/profile/profileService";
import { ProfileView } from "@/components/profile/ProfileView";

export const dynamic = "force-dynamic";

export default async function ProfilePage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  let profile: PublicUserProfile;
  try {
    profile = await getAuthenticatedProfile(user);
  } catch (err) {
    console.warn("Prisma error loading profile page:", err);
    profile = buildPublicProfileDto({
      email: user.email || "",
      name: extractSupabaseDisplayName(user),
      createdAt: user.created_at || new Date(),
      stats: { totalJobs: 0, completedJobs: 0, processingJobs: 0 },
    });
  }

  return <ProfileView initialProfile={profile} />;
}
