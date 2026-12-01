export interface LoginValidationInput {
  email: string;
  password: string;
}

export interface SignupValidationInput {
  fullName: string;
  email: string;
  password: string;
  confirmPassword: string;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function sanitizeRedirectPath(
  candidate: string | null | undefined,
  fallback = "/dashboard"
): string {
  if (!candidate || typeof candidate !== "string") {
    return fallback;
  }
  const trimmed = candidate.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return fallback;
  }
  return trimmed;
}

export function validateLoginInput(input: LoginValidationInput): string | null {
  const email = input.email.trim();
  if (!email) {
    return "Please enter your email address.";
  }
  if (!EMAIL_REGEX.test(email)) {
    return "Please enter a valid email address.";
  }
  if (!input.password) {
    return "Please enter your password.";
  }
  return null;
}

export function validateSignupInput(input: SignupValidationInput): string | null {
  const fullName = input.fullName.trim();
  if (fullName.length < 2) {
    return "Full name must be at least 2 characters.";
  }
  if (fullName.length > 80) {
    return "Full name must be 80 characters or fewer.";
  }

  const email = input.email.trim();
  if (!email || !EMAIL_REGEX.test(email)) {
    return "Please enter a valid email address.";
  }

  if (!input.password || input.password.length < 6) {
    return "Password must be at least 6 characters long.";
  }

  if (input.password !== input.confirmPassword) {
    return "Passwords do not match.";
  }

  return null;
}

export function formatAuthErrorMessage(rawMessage: string | null | undefined): string {
  const msg = (rawMessage || "").trim();
  if (!msg) {
    return "Authentication failed. Please try again.";
  }
  const lower = msg.toLowerCase();
  if (lower.includes("invalid login credentials")) {
    return "Invalid email or password. Please check your credentials and try again.";
  }
  if (lower.includes("email not confirmed")) {
    return "Please confirm your email address via the verification link before signing in.";
  }
  if (lower.includes("user already registered")) {
    return "An account with this email already exists. Please sign in instead.";
  }
  if (lower.includes("missing_supabase_configuration")) {
    return "Authentication service is not configured in this environment.";
  }
  return msg;
}

/**
 * Signs out the current browser session without cancelling or deleting any
 * persisted background generation jobs, outbox events, or articles.
 */
export async function performClientSignOut(options: {
  signOut: () => Promise<{ error: { message: string } | null }>;
  onSuccess?: () => void;
}): Promise<void> {
  const { error } = await options.signOut();
  if (error) {
    throw new Error(error.message || "Failed to sign out cleanly.");
  }
  options.onSuccess?.();
}
