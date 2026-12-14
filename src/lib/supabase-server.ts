import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

export function getSupabaseEnv() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  return {
    url,
    publishableKey,
    isConfigured: Boolean(url && publishableKey)
  };
}

export async function createServerSupabaseClient(options: { requestTimeoutMs?: number } = {}) {
  const env = getSupabaseEnv();
  if (!env.url || !env.publishableKey) {
    throw new Error(
      "Supabase no esta configurado. Revisa NEXT_PUBLIC_SUPABASE_URL y NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY en Vercel."
    );
  }

  const cookieStore = await cookies();

  const requestFetch: typeof fetch | undefined = options.requestTimeoutMs
    ? (input, init) => {
        const timeoutSignal = AbortSignal.timeout(options.requestTimeoutMs!);
        const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
        return fetch(input, { ...init, signal });
      }
    : undefined;

  return createServerClient(
    env.url,
    env.publishableKey,
    {
      ...(requestFetch ? { global: { fetch: requestFetch } } : {}),
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => {
              cookieStore.set(name, value, options);
            });
          } catch {
            // Server Components cannot set cookies. Server Actions and Route Handlers can.
          }
        }
      }
    }
  );
}
