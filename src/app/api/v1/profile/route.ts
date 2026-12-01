import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  ProfileValidationError,
  getAuthenticatedProfile,
  updateAuthenticatedProfileName,
} from "@/lib/profile/profileService";

export const dynamic = "force-dynamic";

async function resolveSessionUser() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser();

    if (error || !user) {
      return { supabase: null, user: null };
    }
    return { supabase, user };
  } catch {
    return { supabase: null, user: null };
  }
}

export async function GET() {
  try {
    const { user } = await resolveSessionUser();

    if (!user) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: "UNAUTHORIZED",
            message: "Authentication required. Please sign in to view your profile.",
          },
        },
        { status: 401 }
      );
    }

    const profile = await getAuthenticatedProfile(user);
    return NextResponse.json({
      success: true,
      data: profile,
    });
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: "INTERNAL_ERROR",
          message: err?.message || "Failed to load user profile.",
        },
      },
      { status: 500 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const { supabase, user } = await resolveSessionUser();

    if (!supabase || !user) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: "UNAUTHORIZED",
            message: "Authentication required. Please sign in to update your profile.",
          },
        },
        { status: 401 }
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid JSON payload.",
          },
        },
        { status: 400 }
      );
    }

    const updatedProfile = await updateAuthenticatedProfileName({
      authUser: user,
      rawBody,
      updateAuthMetadata: async (nextName) => {
        await supabase.auth.updateUser({
          data: {
            full_name: nextName,
            name: nextName,
          },
        });
      },
    });

    return NextResponse.json({
      success: true,
      data: updatedProfile,
    });
  } catch (err: any) {
    if (err instanceof ProfileValidationError) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: "VALIDATION_ERROR",
            message: err.message,
          },
        },
        { status: 400 }
      );
    }

    return NextResponse.json(
      {
        success: false,
        error: {
          code: "INTERNAL_ERROR",
          message: err?.message || "Failed to update user profile.",
        },
      },
      { status: 500 }
    );
  }
}
